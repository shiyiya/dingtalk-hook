// 钉钉 macOS 客户端消息/会话只读监听库（仅用于隔离副本或经确认的调试环境）。
// 只观察回调参数并写日志，不修改参数、不替换业务结果。
#import <Foundation/Foundation.h>
#import <objc/runtime.h>
#import <objc/message.h>
#import <mach-o/dyld.h>
#import <dispatch/dispatch.h>
#import <pthread.h>
#import <unistd.h>
#import <stdarg.h>
#import <stdlib.h>
#import <string.h>

static FILE *g_log = NULL;
static FILE *g_events = NULL;
static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;

static void log_line(NSString *fmt, ...);
static NSString *clip(NSString *s, NSUInteger max);
static id prop_obj(id obj, const char *name);
static NSString *prop_string(id obj, const char *name);
static NSString *lookup_conversation_title(NSString *cid);
static void cache_conversation_title(NSString *cid, NSString *title);

static FILE *g_images = NULL;
static NSMutableSet<NSString *> *g_image_seen = nil;
static dispatch_queue_t g_image_queue = NULL;

static void append_image_record(NSDictionary *entry) {
    if (!entry) return;
    NSError *err = nil;
    NSData *data = [NSJSONSerialization dataWithJSONObject:entry options:0 error:&err];
    if (!data) return;
    pthread_mutex_lock(&g_lock);
    if (!g_images) {
        const char *env = getenv("DT_MONITOR_IMAGES");
        const char *path = (env && env[0]) ? env : "/tmp/dt_monitor.images.jsonl";
        g_images = fopen(path, "a");
    }
    if (g_images) {
        fwrite(data.bytes, 1, data.length, g_images);
        fputc('\n', g_images);
        fflush(g_images);
    }
    pthread_mutex_unlock(&g_lock);
}

static void image_add_unique(NSMutableArray<NSString *> *arr, NSString *value) {
    if (!value.length) return;
    if (![arr containsObject:value]) [arr addObject:value];
}

static void scan_image_value(id v, NSMutableArray<NSString *> *auths, NSMutableArray<NSString *> *mediaIds, int depth);

static void scan_image_string(NSString *raw, NSMutableArray<NSString *> *auths, NSMutableArray<NSString *> *mediaIds, int depth) {
    if (!raw.length || depth > 24) return;
    NSString *t = [raw stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    if (!t.length) return;
    if (t.length <= 200000 && ([t hasPrefix:@"{"] || [t hasPrefix:@"["])) {
        NSData *data = [t dataUsingEncoding:NSUTF8StringEncoding];
        if (data) {
            id parsed = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
            if (parsed) {
                scan_image_value(parsed, auths, mediaIds, depth + 1);
                return;
            }
        }
    }
    if (t.length < 8 || t.length > 512) return;
    if ([t rangeOfCharacterFromSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]].location != NSNotFound) return;
    NSString *value = t;
    if ([value hasPrefix:@"mediaId://"]) value = [value substringFromIndex:[@"mediaId://" length]];
    NSCharacterSet *allowed = [NSCharacterSet characterSetWithCharactersInString:
                               @"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_@$-.+="];
    if ([value rangeOfCharacterFromSet:[allowed invertedSet]].location != NSNotFound) return;
    if ([value hasPrefix:@"$"] && value.length >= 16) {
        image_add_unique(auths, value);
    } else if ([value hasPrefix:@"@"] && value.length >= 8) {
        image_add_unique(mediaIds, value);
    }
}

static void scan_image_value(id v, NSMutableArray<NSString *> *auths, NSMutableArray<NSString *> *mediaIds, int depth) {
    if (!v || depth > 24) return;
    if ([v isKindOfClass:[NSString class]]) {
        scan_image_string((NSString *)v, auths, mediaIds, depth);
        return;
    }
    if ([v isKindOfClass:[NSArray class]]) {
        for (id item in (NSArray *)v) scan_image_value(item, auths, mediaIds, depth + 1);
        return;
    }
    if ([v isKindOfClass:[NSDictionary class]]) {
        NSDictionary *dict = (NSDictionary *)v;
        for (id k in dict) {
            NSString *key = [k isKindOfClass:[NSString class]] ? (NSString *)k : [k description];
            if ([key isEqualToString:@"biz_custom_media_id"]) continue;
            id val = dict[k];
            if ([key.lowercaseString containsString:@"authmedia"] && [val isKindOfClass:[NSString class]]) {
                NSString *s = [(NSString *)val stringByTrimmingCharactersInSet:
                               [NSCharacterSet whitespaceAndNewlineCharacterSet]];
                if (s.length >= 8) image_add_unique(auths, s);
            }
            scan_image_value(val, auths, mediaIds, depth + 1);
        }
    }
}

static NSString *sniff_image_ext(NSData *data) {
    if (!data || data.length < 4) return nil;
    const unsigned char *b = (const unsigned char *)data.bytes;
    if (data.length >= 8 && b[0] == 0x89 && b[1] == 0x50 && b[2] == 0x4e && b[3] == 0x47) return @"png";
    if (b[0] == 0xff && b[1] == 0xd8 && b[2] == 0xff) return @"jpg";
    if (data.length >= 6 && b[0] == 'G' && b[1] == 'I' && b[2] == 'F') return @"gif";
    if (data.length >= 12 && b[0] == 'R' && b[1] == 'I' && b[2] == 'F' && b[3] == 'F' &&
        b[8] == 'W' && b[9] == 'E' && b[10] == 'B' && b[11] == 'P') return @"webp";
    if (b[0] == 'B' && b[1] == 'M') return @"bmp";
    return nil;
}

static NSString *normalize_url_string(id obj) {
    if (!obj) return nil;
    NSString *s = nil;
    if ([obj isKindOfClass:[NSURL class]]) s = [(NSURL *)obj absoluteString];
    else if ([obj isKindOfClass:[NSString class]]) s = (NSString *)obj;
    else if ([obj respondsToSelector:@selector(absoluteString)]) s = [(NSURL *)obj absoluteString];
    if (!s.length) return nil;
    s = [s stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    if ([s hasPrefix:@"//"]) s = [@"https:" stringByAppendingString:s];
    return s.length ? s : nil;
}

static NSData *sync_fetch_http(NSString *urlString, long *statusOut) {
    if (statusOut) *statusOut = 0;
    NSURL *url = [NSURL URLWithString:urlString];
    if (!url || !url.scheme.length) return nil;
    if (![url.scheme isEqualToString:@"http"] && ![url.scheme isEqualToString:@"https"]) return nil;
    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    __block NSData *result = nil;
    __block long status = 0;
    NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:url
                                                       cachePolicy:NSURLRequestUseProtocolCachePolicy
                                                   timeoutInterval:12.0];
    req.HTTPMethod = @"GET";
    NSURLSessionDataTask *task = [[NSURLSession sharedSession] dataTaskWithRequest:req
        completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
            if ([response isKindOfClass:[NSHTTPURLResponse class]]) {
                status = (long)[(NSHTTPURLResponse *)response statusCode];
            }
            if (!error && data.length > 0 && data.length <= 20 * 1024 * 1024) {
                result = data;
            }
            dispatch_semaphore_signal(sem);
        }];
    [task resume];
    if (dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(14 * NSEC_PER_SEC))) != 0) {
        [task cancel];
        status = -1;
    }
    if (statusOut) *statusOut = status;
    return result;
}

static void download_active_image(NSString *mediaId, NSString *authMediaId, NSString *cid, long long mid) {
    @autoreleasepool {
        NSString *m = mediaId ?: @"";
        NSString *a = authMediaId ?: @"";
        NSString *c = cid ?: @"";
        NSMutableArray<NSString *> *candidates = [NSMutableArray array];
        Class util = NSClassFromString(@"DTMojoUtil");
        if (util) {
            SEL selIM = NSSelectorFromString(@"IMImageHttpURLFromMediaId:authMediaId:cid:mid:imageMode:");
            if (class_getClassMethod(util, selIM)) {
                for (long long mode = 0; mode <= 2; mode++) {
                    @try {
                        id u = ((id (*)(id, SEL, id, id, id, long long, long long))objc_msgSend)(
                            (id)util, selIM, m, a, c, mid, mode);
                        NSString *us = normalize_url_string(u);
                        if (us && ![candidates containsObject:us]) [candidates addObject:us];
                    } @catch (NSException *ex) {
                        log_line(@"[image] url gen(IM) failed reason=%@", ex.reason ?: @"?");
                    }
                }
            }
            SEL selHttp = NSSelectorFromString(@"httpURLFromMediaId:authMediaId:imageMode:");
            if (class_getClassMethod(util, selHttp)) {
                for (long long mode = 0; mode <= 2; mode++) {
                    @try {
                        id u = ((id (*)(id, SEL, id, id, long long))objc_msgSend)(
                            (id)util, selHttp, m, a, mode);
                        NSString *us = normalize_url_string(u);
                        if (us && ![candidates containsObject:us]) [candidates addObject:us];
                    } @catch (NSException *ex) {
                        log_line(@"[image] url gen(http) failed reason=%@", ex.reason ?: @"?");
                    }
                }
            }
            if (a.length) {
                SEL selCS = NSSelectorFromString(@"CSpaceImageHttpURLFromAuthMediaId:");
                if (class_getClassMethod(util, selCS)) {
                    @try {
                        id u = ((id (*)(id, SEL, id))objc_msgSend)((id)util, selCS, a);
                        NSString *us = normalize_url_string(u);
                        if (us && ![candidates containsObject:us]) [candidates addObject:us];
                    } @catch (NSException *ex) {
                        log_line(@"[image] url gen(CSpace) failed reason=%@", ex.reason ?: @"?");
                    }
                }
            }
        }
        if (!candidates.count) {
            log_line(@"[image] no download url media=%@ auth=%@", clip(m, 24), clip(a, 24));
            return;
        }
        NSString *dir = [NSTemporaryDirectory() stringByAppendingPathComponent:@"dt_monitor_images"];
        [[NSFileManager defaultManager] createDirectoryAtPath:dir withIntermediateDirectories:YES
                                                      attributes:@{NSFilePosixPermissions: @(0700)} error:nil];
        NSData *bestData = nil;
        NSString *bestExt = nil;
        NSUInteger validCount = 0;
        for (NSString *urlString in candidates) {
            long status = 0;
            NSData *data = sync_fetch_http(urlString, &status);
            NSString *ext = sniff_image_ext(data);
            if (!data.length || !ext) continue;
            validCount += 1;
            if (!bestData || data.length > bestData.length) {
                bestData = data;
                bestExt = ext;
            }
        }
        if (!bestData) {
            log_line(@"[image] fetch failed all=%lu media=%@ auth=%@",
                     (unsigned long)candidates.count, clip(m, 24), clip(a, 24));
            return;
        }
        NSString *fileName = [[[NSUUID UUID] UUIDString] stringByAppendingPathExtension:bestExt];
        NSString *path = [dir stringByAppendingPathComponent:fileName];
        NSError *werr = nil;
        if (![bestData writeToFile:path options:NSDataWritingAtomic error:&werr]) {
            log_line(@"[image] write failed reason=%@", werr.localizedDescription ?: @"?");
            return;
        }
        [[NSFileManager defaultManager] setAttributes:@{NSFilePosixPermissions: @(0600)}
                                         ofItemAtPath:path error:nil];
        NSMutableDictionary *rec = [NSMutableDictionary dictionary];
        rec[@"ts"] = @((long long)([[NSDate date] timeIntervalSince1970] * 1000.0));
        rec[@"cid"] = c;
        rec[@"messageId"] = @(mid);
        rec[@"mediaId"] = m;
        rec[@"authMediaId"] = a;
        rec[@"path"] = path;
        rec[@"bytes"] = @(bestData.length);
        append_image_record(rec);
        log_line(@"[image] downloaded ext=%@ bytes=%lu valid=%lu media=%@ auth=%@ path=%@",
                 bestExt, (unsigned long)bestData.length, (unsigned long)validCount,
                 clip(m, 24), clip(a, 32), path);
    }
}

static void schedule_active_image_downloads(NSDictionary *eventDict, id msg) {
    if (!eventDict || !msg) return;
    NSMutableArray<NSString *> *auths = [NSMutableArray array];
    NSMutableArray<NSString *> *mediaIds = [NSMutableArray array];
    scan_image_value(eventDict, auths, mediaIds, 0);
    if (!mediaIds.count) {
        id ext = prop_obj(msg, "extension");
        if ([ext isKindOfClass:[NSDictionary class]]) {
            NSString *bizMediaId = prop_string((NSDictionary *)ext, "biz_custom_media_id");
            if (bizMediaId.length) image_add_unique(mediaIds, bizMediaId);
        }
    }
    if (!auths.count && !mediaIds.count) return;
    NSString *cid = prop_string(msg, "conversationId") ?: @"";
    NSString *midStr = prop_string(msg, "messageId") ?: @"0";
    long long mid = [midStr longLongValue];
    NSArray<NSString *> *authList = auths.count ? auths : @[@""];
    NSArray<NSString *> *mediaList = mediaIds.count ? mediaIds : @[@""];
    NSUInteger scheduled = 0;
    for (NSString *a in authList) {
        for (NSString *m in mediaList) {
            if (scheduled >= 4) break;
            if (!a.length && !m.length) continue;
            NSString *key = [NSString stringWithFormat:@"%@|%@", a, m];
            pthread_mutex_lock(&g_lock);
            if (!g_image_seen) g_image_seen = [NSMutableSet set];
            if (g_image_seen.count >= 5000) [g_image_seen removeAllObjects];
            BOOL seen = [g_image_seen containsObject:key];
            if (!seen) [g_image_seen addObject:key];
            if (!g_image_queue) {
                g_image_queue = dispatch_queue_create("com.qoder.dtmonitor.image", DISPATCH_QUEUE_SERIAL);
            }
            dispatch_queue_t imageQueue = g_image_queue;
            pthread_mutex_unlock(&g_lock);
            if (seen) continue;
            scheduled += 1;
            NSString *aa = [a copy];
            NSString *mm = [m copy];
            dispatch_async(imageQueue, ^{
                download_active_image(mm, aa, cid, mid);
            });
        }
        if (scheduled >= 4) break;
    }
}

static void log_line(NSString *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    NSString *msg = [[NSString alloc] initWithFormat:fmt arguments:ap];
    va_end(ap);
    pthread_mutex_lock(&g_lock);
    if (!g_log) {
        const char *env = getenv("DT_MONITOR_LOG");
        const char *path = (env && env[0]) ? env : "/tmp/dt_monitor.log";
        g_log = fopen(path, "a");
    }
    if (g_log) {
        fprintf(g_log, "%s\n", msg.UTF8String);
        fflush(g_log);
    }
    pthread_mutex_unlock(&g_lock);
}

static void write_event_json(NSDictionary *event) {
    if (!event) return;
    pthread_mutex_lock(&g_lock);
    if (!g_events) {
        const char *env = getenv("DT_MONITOR_EVENTS");
        if (env && env[0]) g_events = fopen(env, "a");
    }
    BOOL ready = g_events != NULL;
    pthread_mutex_unlock(&g_lock);
    if (!ready) return;
    @try {
        if (![NSJSONSerialization isValidJSONObject:event]) {
            log_line(@"[event-json] invalid event object");
            return;
        }
        NSError *err = nil;
        NSData *data = [NSJSONSerialization dataWithJSONObject:event options:0 error:&err];
        if (!data) {
            log_line(@"[event-json] encode failed: %@", err.localizedDescription ?: @"?");
            return;
        }
        pthread_mutex_lock(&g_lock);
        if (g_events) {
            fwrite(data.bytes, 1, data.length, g_events);
            fputc('\n', g_events);
            fflush(g_events);
        }
        pthread_mutex_unlock(&g_lock);
    } @catch (NSException *ex) {
        log_line(@"[event-json] write error: %@", ex.reason ?: @"?");
    }
}

static NSString *clip(NSString *s, NSUInteger max) {
    if (!s) return @"";
    NSString *v = [s stringByReplacingOccurrencesOfString:@"\n" withString:@" "];
    v = [v stringByReplacingOccurrencesOfString:@"\r" withString:@" "];
    if (v.length > max) v = [[v substringToIndex:max] stringByAppendingString:@"..."];
    return v;
}

static id prop_obj(id obj, const char *name) {
    if (!obj || !name) return nil;
    @try {
        // 用 KVC 读取：自动兼容对象/基本类型属性，避免把非对象 getter 返回值强转成 id 导致崩溃。
        return [obj valueForKey:[NSString stringWithUTF8String:name]];
    } @catch (__unused NSException *e) {
        return nil;
    }
}

static NSString *prop_string(id obj, const char *name) {
    id v = prop_obj(obj, name);
    if (!v) return nil;
    if ([v isKindOfClass:[NSString class]]) return (NSString *)v;
    if ([v isKindOfClass:[NSNumber class]]) return [(NSNumber *)v stringValue];
    if ([v isKindOfClass:[NSAttributedString class]]) return [(NSAttributedString *)v string];
    return [v description];
}

static NSString *clip_preserve_lines(NSString *s, NSUInteger max) {
    if (!s) return @"";
    if (s.length > max) return [[s substringToIndex:max] stringByAppendingString:@"..."];
    return s;
}

static BOOL is_quote_related_key(NSString *key) {
    if (!key.length) return NO;
    NSString *lower = key.lowercaseString;
    static NSArray<NSString *> *needles = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        needles = @[@"quote", @"reply", @"refer", @"origin", @"original", @"source",
                    @"parent", @"thread", @"citation", @"context", @"history",
                    @"relate", @"root", @"ref"];
    });
    for (NSString *n in needles) {
        if ([lower containsString:n]) return YES;
    }
    return NO;
}

static NSArray<NSString *> *class_property_names(id obj) {
    NSMutableArray<NSString *> *names = [NSMutableArray array];
    if (!obj) return names;
    Class cls = [obj class];
    int guard = 0;
    while (cls && cls != [NSObject class] && guard++ < 12) {
        unsigned int count = 0;
        objc_property_t *props = class_copyPropertyList(cls, &count);
        if (props) {
            for (unsigned int i = 0; i < count; i++) {
                const char *n = property_getName(props[i]);
                if (n && n[0]) [names addObject:[NSString stringWithUTF8String:n]];
            }
            free(props);
        }
        cls = class_getSuperclass(cls);
    }
    return names;
}

static id quote_safe_value(id v, NSUInteger depth) {
    if (!v || v == (id)[NSNull null]) return [NSNull null];
    if ([v isKindOfClass:[NSString class]]) return clip_preserve_lines((NSString *)v, 6000);
    if ([v isKindOfClass:[NSNumber class]]) return v;
    if ([v isKindOfClass:[NSAttributedString class]]) {
        return clip_preserve_lines([(NSAttributedString *)v string], 6000) ?: @"";
    }
    if ([v isKindOfClass:[NSDate class]]) return @((long long)([(NSDate *)v timeIntervalSince1970] * 1000.0));
    if ([v isKindOfClass:[NSData class]]) {
        return [NSString stringWithFormat:@"<NSData %lu bytes>", (unsigned long)[(NSData *)v length]];
    }
    if (depth >= 4) return clip([v description], 1000) ?: @"";
    if ([v isKindOfClass:[NSArray class]]) {
        NSArray *a = (NSArray *)v;
        NSMutableArray *out = [NSMutableArray array];
        NSUInteger n = MIN(a.count, (NSUInteger)20);
        for (NSUInteger i = 0; i < n; i++) [out addObject:quote_safe_value(a[i], depth + 1)];
        return out;
    }
    if ([v isKindOfClass:[NSDictionary class]]) {
        NSDictionary *dict = (NSDictionary *)v;
        NSMutableDictionary *out = [NSMutableDictionary dictionary];
        NSUInteger i = 0;
        for (id k in dict) {
            if (i++ >= 40) break;
            NSString *key = [k isKindOfClass:[NSString class]] ? k : [k description];
            if (!key) continue;
            out[key] = quote_safe_value(dict[k], depth + 1);
        }
        return out;
    }
    // 被引用消息可能是自定义消息对象：递归提取文字与嵌套 messageContent，其他未知属性保持轻量。
    NSMutableDictionary *out = [NSMutableDictionary dictionary];
    NSString *cls = NSStringFromClass([v class]);
    if (cls) out[@"cls"] = cls;
    NSArray<NSString *> *keys = @[@"conversationId", @"messageId", @"localId", @"senderId", @"senderName",
                                  @"displayName", @"messageType", @"messageContentType", @"createdAtMsec",
                                  @"updateTS", @"text", @"content", @"displayText", @"markdown", @"summary",
                                  @"title", @"messageContent", @"extension", @"privateExtension",
                                  @"replyContent", @"replyText", @"sourceContent", @"sourceText",
                                  @"quoteMessage", @"quoteContent", @"quoteText", @"quoteMsg",
                                  @"originMsg", @"originContent", @"originText", @"originMessage",
                                  @"originalMsg", @"originalText", @"originalContent", @"originalMessage",
                                  @"replyMessage", @"replyMsg", @"referMessage", @"referMsg",
                                  @"sourceMessage", @"sourceMsg", @"parentMessage", @"parentMsg",
                                  @"rootMessage", @"rootMsg"];
    for (NSString *key in keys) {
        id pv = prop_obj(v, key.UTF8String);
        if (!pv) continue;
        out[key] = quote_safe_value(pv, depth + 1);
    }
    for (NSString *name in class_property_names(v)) {
        if (out[name]) continue;
        if (!is_quote_related_key(name)) continue;
        id pv = prop_obj(v, name.UTF8String);
        if (!pv) continue;
        out[name] = quote_safe_value(pv, depth + 1);
    }
    if (out.count > 1) return out;
    return clip([v description], 1000) ?: @"";
}

static NSDictionary *related_props_dict(id obj) {
    if (!obj) return nil;
    NSMutableDictionary *out = [NSMutableDictionary dictionary];
    for (NSString *name in class_property_names(obj)) {
        if (!is_quote_related_key(name)) continue;
        id v = prop_obj(obj, name.UTF8String);
        if (!v) continue;
        if ([v isKindOfClass:[NSString class]] && [(NSString *)v length] == 0) continue;
        out[name] = quote_safe_value(v, 0);
    }
    return out.count ? out : nil;
}

static NSDictionary *related_dict_for_value(id v) {
    if (!v) return nil;
    if ([v isKindOfClass:[NSDictionary class]]) {
        NSDictionary *dict = (NSDictionary *)v;
        NSMutableDictionary *out = [NSMutableDictionary dictionary];
        NSUInteger i = 0;
        for (id k in dict) {
            if (i++ >= 40) break;
            NSString *key = [k isKindOfClass:[NSString class]] ? k : [k description];
            if (!key || !is_quote_related_key(key)) continue;
            out[key] = quote_safe_value(dict[k], 0);
        }
        return out.count ? out : nil;
    }
    return related_props_dict(v);
}

static NSDictionary *quote_context_dict(id obj) {
    if (!obj) return nil;
    NSMutableDictionary *ctx = [NSMutableDictionary dictionary];
    NSDictionary *own = related_dict_for_value(obj);
    if (own) [ctx addEntriesFromDictionary:own];
    if (![obj isKindOfClass:[NSDictionary class]]) {
        for (NSString *ck in @[@"extension", @"privateExtension"]) {
            id container = prop_obj(obj, ck.UTF8String);
            NSDictionary *related = related_dict_for_value(container);
            if (related) ctx[ck] = related;
        }
    }
    return ctx.count ? ctx : nil;
}

static NSString *safe_desc(id obj) {
    if (!obj) return @"nil";
    if ([obj isKindOfClass:[NSString class]]) return [NSString stringWithFormat:@"\"%@\"", clip((NSString *)obj, 200)];
    if ([obj isKindOfClass:[NSNumber class]]) return [(NSNumber *)obj stringValue];
    return [NSString stringWithFormat:@"<%@:%p>", NSStringFromClass([obj class]), obj];
}

static NSString *message_summary(id msg) {
    if (!msg) return @"nil";
    NSMutableString *s = [NSMutableString stringWithFormat:@"{cls=%@", NSStringFromClass([msg class])];
    NSString *mid = prop_string(msg, "messageId");
    if (mid) [s appendFormat:@" messageId=%@", clip(mid, 80)];
    NSString *cid = prop_string(msg, "conversationId");
    if (cid) [s appendFormat:@" cid=%@", clip(cid, 80)];
    NSString *sender = prop_string(msg, "senderId");
    if (sender) [s appendFormat:@" senderId=%@", clip(sender, 80)];
    id mt = prop_obj(msg, "messageType");
    if (mt) [s appendFormat:@" type=%@", safe_desc(mt)];
    NSString *text = prop_string(msg, "text");
    if (!text) text = prop_string(msg, "displayText");
    if (!text) text = prop_string(msg, "content");
    if (text.length > 0) [s appendFormat:@" text=\"%@\"", clip(text, 160)];
    [s appendString:@"}"];
    return s;
}

static NSString *messages_summary(id arr) {
    if (!arr) return @"nil";
    if (![arr isKindOfClass:[NSArray class]]) return safe_desc(arr);
    NSArray *a = (NSArray *)arr;
    NSMutableString *s = [NSMutableString stringWithFormat:@"count=%lu items=[", (unsigned long)a.count];
    NSUInteger n = MIN(a.count, (NSUInteger)3);
    for (NSUInteger i = 0; i < n; i++) {
        if (i > 0) [s appendString:@", "];
        [s appendString:message_summary(a[i])];
    }
    [s appendString:@"]"];
    return s;
}

static NSString *conversation_summary(id conv) {
    if (!conv) return @"nil";
    NSMutableString *s = [NSMutableString stringWithFormat:@"{cls=%@", NSStringFromClass([conv class])];
    NSString *cid = prop_string(conv, "conversationId");
    if (cid) [s appendFormat:@" cid=%@", clip(cid, 80)];
    NSString *title = prop_string(conv, "title");
    if (!title) title = prop_string(conv, "displayTitle");
    if (title) [s appendFormat:@" title=\"%@\"", clip(title, 80)];
    id lm = prop_obj(conv, "lastMessage");
    if (lm) [s appendFormat:@" lastMessage=%@", message_summary(lm)];
    [s appendString:@"}"];
    return s;
}

static id json_safe_value(id v, NSUInteger depth) {
    if (!v || v == (id)[NSNull null]) return [NSNull null];
    if ([v isKindOfClass:[NSString class]] || [v isKindOfClass:[NSNumber class]]) return v;
    if ([v isKindOfClass:[NSAttributedString class]]) return [(NSAttributedString *)v string] ?: @"";
    if ([v isKindOfClass:[NSDate class]]) return @((long long)([(NSDate *)v timeIntervalSince1970] * 1000.0));
    if (depth >= 3) return clip([v description], 500) ?: @"";
    if ([v isKindOfClass:[NSArray class]]) {
        NSArray *a = (NSArray *)v;
        NSMutableArray *out = [NSMutableArray array];
        NSUInteger n = MIN(a.count, (NSUInteger)40);
        for (NSUInteger i = 0; i < n; i++) [out addObject:json_safe_value(a[i], depth + 1)];
        return out;
    }
    if ([v isKindOfClass:[NSDictionary class]]) {
        NSDictionary *dict = (NSDictionary *)v;
        NSMutableDictionary *out = [NSMutableDictionary dictionary];
        NSUInteger i = 0;
        for (id k in dict) {
            if (i++ >= 40) break;
            NSString *key = [k isKindOfClass:[NSString class]] ? k : [k description];
            if (!key) continue;
            out[key] = json_safe_value(dict[k], depth + 1);
        }
        return out;
    }
    return clip([v description], 1000) ?: @"";
}

static NSArray *custom_attachments_from_content(id mc) {
    id value = prop_obj(mc, "attachments");
    if (![value isKindOfClass:[NSArray class]]) return nil;
    NSArray *items = (NSArray *)value;
    NSMutableArray *out = [NSMutableArray array];
    NSUInteger limit = MIN(items.count, (NSUInteger)8);
    NSArray<NSString *> *keys = @[@"url", @"pictureUrl", @"filePath", @"fileName", @"mediaId",
                                  @"authMediaId", @"fileType", @"type", @"size", @"isPreload",
                                  @"extension"];
    for (NSUInteger i = 0; i < limit; i++) {
        id item = items[i];
        if (!item) continue;
        NSMutableDictionary *entry = [NSMutableDictionary dictionary];
        NSString *itemCls = NSStringFromClass([item class]);
        if (itemCls) entry[@"cls"] = itemCls;
        for (NSString *key in keys) {
            id v = prop_obj(item, key.UTF8String);
            if (!v) continue;
            id safe = json_safe_value(v, 1);
            if ([safe isKindOfClass:[NSString class]] && [(NSString *)safe length] > 4096) {
                safe = [[(NSString *)safe substringToIndex:4096] stringByAppendingString:@"..."];
            }
            entry[key] = safe;
        }
        if (entry.count > 1) [out addObject:entry];
    }
    return out.count ? out : nil;
}

static NSDictionary *message_content_dict(id mc) {
    if (!mc) return nil;
    NSMutableDictionary *d = [NSMutableDictionary dictionary];
    NSString *cls = NSStringFromClass([mc class]);
    if (cls) d[@"cls"] = cls;
    NSArray<NSString *> *keys = @[@"contentType", @"text", @"content", @"displayText",
                                  @"markdown", @"title", @"summary", @"templateId", @"templateData",
                                  @"replyContent", @"replyText", @"sourceContent", @"sourceText",
                                  @"filePath", @"url", @"mediaId", @"authMediaId", @"fileName",
                                  @"fileType", @"pictureType", @"pictureFileType", @"width", @"height",
                                  @"orientation", @"isEmotion", @"fileId", @"isEncrypt", @"spaceId",
                                  @"appId", @"fileSize", @"size", @"hash", @"orgId", @"priority",
                                  @"picType", @"extension", @"downloadStatus", @"uploadStatus"];
    for (NSString *key in keys) {
        id v = prop_obj(mc, key.UTF8String);
        if (!v) continue;
        id safe = json_safe_value(v, 0);
        if ([safe isKindOfClass:[NSString class]] && [(NSString *)safe length] > 4096) {
            safe = [[(NSString *)safe substringToIndex:4096] stringByAppendingString:@"..."];
        }
        d[key] = safe;
    }
    NSArray *attachments = custom_attachments_from_content(mc);
    if (attachments) d[@"attachments"] = attachments;
    NSDictionary *mcRelated = quote_context_dict(mc);
    if (mcRelated) d[@"quoteContext"] = mcRelated;
    // 图片原始数据可能很大，只记录长度，避免事件 JSONL 膨胀。
    NSString *pictureData = prop_string(mc, "pictureData");
    if (pictureData.length > 0) d[@"pictureDataLength"] = @(pictureData.length);
    return d;
}

static NSString *extract_message_text(id msg) {
    id mc = prop_obj(msg, "messageContent");
    if (mc) {
        NSArray<NSString *> *keys = @[@"text", @"displayText", @"content", @"markdown", @"summary", @"title"];
        for (NSString *key in keys) {
            id v = prop_obj(mc, key.UTF8String);
            if ([v isKindOfClass:[NSString class]] && [(NSString *)v length] > 0) return (NSString *)v;
            if ([v isKindOfClass:[NSAttributedString class]] && [(NSAttributedString *)v string].length > 0) {
                return [(NSAttributedString *)v string];
            }
        }
        NSArray<NSString *> *replyKeys = @[@"replyContent", @"replyText", @"displayContent", @"plainText"];
        for (NSString *key in replyKeys) {
            id v = prop_obj(mc, key.UTF8String);
            if ([v isKindOfClass:[NSString class]] && [(NSString *)v length] > 0) return (NSString *)v;
            if ([v isKindOfClass:[NSAttributedString class]] && [(NSAttributedString *)v string].length > 0) {
                return [(NSAttributedString *)v string];
            }
        }
    }
    NSArray<NSString *> *keys = @[@"text", @"displayText", @"content", @"markdown", @"summary", @"title"];
    for (NSString *key in keys) {
        id v = prop_obj(msg, key.UTF8String);
        if ([v isKindOfClass:[NSString class]] && [(NSString *)v length] > 0) return (NSString *)v;
        if ([v isKindOfClass:[NSAttributedString class]] && [(NSAttributedString *)v string].length > 0) {
            return [(NSAttributedString *)v string];
        }
    }
    return nil;
}

static FILE *g_names = NULL;
static NSMutableDictionary<NSString *, NSString *> *g_sender_names = nil;
static NSMutableDictionary<NSString *, NSString *> *g_sender_userids = nil;
static NSMutableSet<NSString *> *g_sender_pending = nil;
static pthread_mutex_t g_name_lock = PTHREAD_MUTEX_INITIALIZER;

static void write_sender_identity(NSString *senderId, NSString *key, NSString *value) {
    if (!senderId.length || !key.length || !value.length) return;
    NSDictionary *entry = @{
        @"ts": @((long long)([[NSDate date] timeIntervalSince1970] * 1000.0)),
        @"senderId": senderId,
        key: value,
    };
    NSError *err = nil;
    NSData *data = [NSJSONSerialization dataWithJSONObject:entry options:0 error:&err];
    if (!data) return;
    pthread_mutex_lock(&g_lock);
    if (!g_names) {
        const char *env = getenv("DT_MONITOR_NAMES");
        const char *path = (env && env[0]) ? env : "/tmp/dt_monitor.names.jsonl";
        g_names = fopen(path, "a");
    }
    if (g_names) {
        fwrite(data.bytes, 1, data.length, g_names);
        fputc('\n', g_names);
        fflush(g_names);
    }
    pthread_mutex_unlock(&g_lock);
}

static NSString *sender_mention_id_from_contact(NSString *senderId) {
    Class csc = NSClassFromString(@"DTMojoContactService");
    SEL sharedSel = NSSelectorFromString(@"sharedService");
    SEL profileSel = NSSelectorFromString(@"getUserProfileWithId:");
    if (!csc || !class_getClassMethod(csc, sharedSel) || !class_getInstanceMethod(csc, profileSel)) return nil;
    @try {
        id svc = ((id (*)(id, SEL))objc_msgSend)((id)csc, sharedSel);
        if (!svc) return nil;
        long long uidNum = [senderId longLongValue];
        if (uidNum <= 0) return nil;
        id profile = ((id (*)(id, SEL, long long))objc_msgSend)(svc, profileSel, uidNum);
        if (!profile) return nil;
        SEL extSel = NSSelectorFromString(@"extension");
        if (![profile respondsToSelector:extSel]) return nil;
        id extObj = ((id (*)(id, SEL))objc_msgSend)(profile, extSel);
        if (![extObj isKindOfClass:[NSString class]]) return nil;
        NSData *extData = [(NSString *)extObj dataUsingEncoding:NSUTF8StringEncoding];
        if (!extData.length) return nil;
        id parsed = [NSJSONSerialization JSONObjectWithData:extData options:0 error:nil];
        if (![parsed isKindOfClass:[NSDictionary class]]) return nil;
        NSDictionary *ext = (NSDictionary *)parsed;
        id staffId = ext[@"exclusive"][@"staffId"];
        if (![staffId isKindOfClass:[NSString class]]) staffId = ext[@"staffId"];
        if (![staffId isKindOfClass:[NSString class]]) return nil;
        NSString *mentionId = [(NSString *)staffId stringByTrimmingCharactersInSet:
                               [NSCharacterSet whitespaceAndNewlineCharacterSet]];
        return mentionId.length ? mentionId : nil;
    } @catch (NSException *ex) {
        log_line(@"[identity] mention lookup failed uid=%@ reason=%@", senderId, ex.reason ?: @"?");
        return nil;
    }
}

static void clear_pending_sender(NSString *senderId) {
    pthread_mutex_lock(&g_name_lock);
    [g_sender_pending removeObject:senderId];
    pthread_mutex_unlock(&g_name_lock);
}

static void resolve_sender_name_async(NSString *senderId) {
    if (!senderId.length || [senderId isEqualToString:@"0"]) return;
    pthread_mutex_lock(&g_name_lock);
    if (!g_sender_names) g_sender_names = [NSMutableDictionary dictionary];
    if (!g_sender_userids) g_sender_userids = [NSMutableDictionary dictionary];
    if (!g_sender_pending) g_sender_pending = [NSMutableSet set];
    BOOL pending = [g_sender_pending containsObject:senderId];
    BOOL needName = g_sender_names[senderId] == nil;
    BOOL needUserId = g_sender_userids[senderId] == nil;
    if (!pending && (needName || needUserId)) [g_sender_pending addObject:senderId];
    pthread_mutex_unlock(&g_name_lock);
    if (pending || (!needName && !needUserId)) return;

    NSString *uid = [senderId copy];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        @autoreleasepool {
            if (needUserId) {
                NSString *mentionId = sender_mention_id_from_contact(uid);
                if (mentionId.length) {
                    write_sender_identity(uid, @"mentionId", mentionId);
                    pthread_mutex_lock(&g_name_lock);
                    if (g_sender_userids.count >= 5000) [g_sender_userids removeAllObjects];
                    g_sender_userids[uid] = mentionId;
                    pthread_mutex_unlock(&g_name_lock);
                }
            }
            if (!needName) {
                clear_pending_sender(uid);
                return;
            }
            Class dc = NSClassFromString(@"DTNameCenter");
            SEL sel = NSSelectorFromString(@"displayNameWithUid:complection:");
            if (!dc || !class_getClassMethod(dc, sel)) {
                clear_pending_sender(uid);
                return;
            }
            void (^cb)(id, id) = [^(id display, id user) {
                @autoreleasepool {
                    NSString *name = [display isKindOfClass:[NSString class]] ? (NSString *)display : nil;
                    name = [name stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
                    if (name.length) {
                        write_sender_identity(uid, @"name", name);
                        pthread_mutex_lock(&g_name_lock);
                        if (g_sender_names.count >= 5000) [g_sender_names removeAllObjects];
                        g_sender_names[uid] = name;
                        [g_sender_pending removeObject:uid];
                        pthread_mutex_unlock(&g_name_lock);
                    } else {
                        clear_pending_sender(uid);
                    }
                }
            } copy];
            @try {
                ((void (*)(id, SEL, id, id))objc_msgSend)((id)dc, sel, uid, cb);
            } @catch (NSException *ex) {
                log_line(@"[name] lookup failed uid=%@ reason=%@", uid, ex.reason ?: @"?");
                clear_pending_sender(uid);
            }
        }
    });
}

static NSDictionary *event_message_dict(id msg) {
    if (!msg) return nil;
    resolve_sender_name_async(prop_string(msg, "senderId"));
    NSMutableDictionary *d = [NSMutableDictionary dictionary];
    NSString *cls = NSStringFromClass([msg class]);
    if (cls) d[@"cls"] = cls;
    NSArray<NSString *> *keys = @[@"conversationId", @"localId", @"messageId", @"senderId", @"senderName",
                                  @"messageType", @"messageContentType", @"createdAtMsec", @"readStatus",
                                  @"recallStatus", @"messageStatus", @"isSilent", @"isQuiet", @"isSelf",
                                  @"content", @"displayName", @"updateTS", @"atOpenIds", @"atCustomRoleIds",
                                  @"atRoleIds", @"extension", @"privateExtension"];
    for (NSString *key in keys) {
        id v = prop_obj(msg, key.UTF8String);
        if (v) d[key] = json_safe_value(v, 0);
    }
    id mc = prop_obj(msg, "messageContent");
    if (mc) d[@"messageContent"] = message_content_dict(mc);
    NSString *text = extract_message_text(msg);
    if (text.length > 0) {
        d[@"text"] = text;
        if (!d[@"content"]) d[@"content"] = text;
    }
    NSDictionary *msgRelated = quote_context_dict(msg);
    NSMutableDictionary *ctx = msgRelated ? [msgRelated mutableCopy] : [NSMutableDictionary dictionary];
    for (NSString *nestedKey in @[@"dingMessage", @"localExtras"]) {
        id nested = prop_obj(msg, nestedKey.UTF8String);
        if (!nested) continue;
        NSDictionary *related = [nested isKindOfClass:[NSDictionary class]]
            ? related_dict_for_value(nested) : quote_context_dict(nested);
        if (related) ctx[nestedKey] = related;
    }
    if (ctx.count) d[@"quoteContext"] = ctx;
    schedule_active_image_downloads(d, msg);
    return d;
}

static NSDictionary *event_conversation_dict(id conv) {
    if (!conv) return nil;
    NSMutableDictionary *d = [NSMutableDictionary dictionary];
    NSString *cls = NSStringFromClass([conv class]);
    if (cls) d[@"cls"] = cls;
    NSArray<NSString *> *keys = @[@"conversationId", @"title", @"displayTitle", @"originConvTitle",
                                  @"lastMessageId", @"lastMsgId", @"localId", @"isSelf"];
    for (NSString *key in keys) {
        id v = prop_obj(conv, key.UTF8String);
        if (v) d[key] = json_safe_value(v, 0);
    }
    id lm = prop_obj(conv, "lastMessage");
    if (lm) d[@"lastMessage"] = event_message_dict(lm);
    return d;
}

static void emit_messages_event(NSString *kind, id cid, id messages, id conversation) {
    @autoreleasepool {
        @try {
            NSMutableDictionary *e = [NSMutableDictionary dictionary];
            e[@"ts"] = @((long long)([[NSDate date] timeIntervalSince1970] * 1000.0));
            e[@"kind"] = kind ?: @"";
            if (cid) e[@"cid"] = json_safe_value(cid, 0);
            NSDictionary *cd = event_conversation_dict(conversation);
            NSString *eventCid = e[@"cid"] ? [e[@"cid"] description] : nil;
            NSString *convCid = cd[@"conversationId"] ? [cd[@"conversationId"] description] : nil;
            BOOL sameConversation = !cd || !eventCid || !convCid || [eventCid isEqualToString:convCid];
            if (cd && sameConversation) {
                e[@"conversation"] = cd;
                if (!e[@"cid"] && cd[@"conversationId"]) e[@"cid"] = cd[@"conversationId"];
                NSString *convTitle = cd[@"title"] ?: cd[@"displayTitle"];
                if (cd[@"conversationId"] && convTitle) {
                    cache_conversation_title(cd[@"conversationId"], convTitle);
                    e[@"conversationTitle"] = convTitle;
                }
            }
            if (!e[@"conversationTitle"] && e[@"cid"]) {
                NSString *title = lookup_conversation_title(e[@"cid"]);
                if (title) e[@"conversationTitle"] = title;
            }
            NSMutableArray *items = [NSMutableArray array];
            if ([messages isKindOfClass:[NSArray class]]) {
                NSArray *a = (NSArray *)messages;
                NSUInteger n = MIN(a.count, (NSUInteger)50);
                for (NSUInteger i = 0; i < n; i++) {
                    NSDictionary *md = event_message_dict(a[i]);
                    if (md) [items addObject:md];
                }
            } else if (messages) {
                NSDictionary *md = event_message_dict(messages);
                if (md) [items addObject:md];
            }
            e[@"messages"] = items;
            write_event_json(e);
        } @catch (NSException *ex) {
            log_line(@"[event-json] messages error: %@", ex.reason ?: @"?");
        }
    }
}

static void emit_last_message_event(NSString *kind, id cid, id lastMessage, long long newIndex, BOOL rollback) {
    @autoreleasepool {
        @try {
            NSMutableDictionary *e = [NSMutableDictionary dictionary];
            e[@"ts"] = @((long long)([[NSDate date] timeIntervalSince1970] * 1000.0));
            e[@"kind"] = kind ?: @"";
            if (cid) e[@"cid"] = json_safe_value(cid, 0);
            if ([e[@"cid"] isKindOfClass:[NSString class]]) {
                NSString *title = lookup_conversation_title(e[@"cid"]);
                if (title) e[@"conversationTitle"] = title;
            }
            NSDictionary *md = event_message_dict(lastMessage);
            e[@"lastMessage"] = md ?: [NSNull null];
            e[@"newIndex"] = @(newIndex);
            e[@"rollback"] = @(rollback ? 1 : 0);
            write_event_json(e);
        } @catch (NSException *ex) {
            log_line(@"[event-json] lastMessage error: %@", ex.reason ?: @"?");
        }
    }
}

static void emit_conversation_event(NSString *kind, id conv, long long index, long long type) {
    @autoreleasepool {
        @try {
            NSMutableDictionary *e = [NSMutableDictionary dictionary];
            e[@"ts"] = @((long long)([[NSDate date] timeIntervalSince1970] * 1000.0));
            e[@"kind"] = kind ?: @"";
            NSDictionary *cd = event_conversation_dict(conv);
            e[@"conversation"] = cd ?: [NSNull null];
            if (cd[@"conversationId"]) e[@"cid"] = cd[@"conversationId"];
            NSString *convTitle = cd[@"title"] ?: cd[@"displayTitle"];
            if (cd[@"conversationId"] && convTitle) {
                cache_conversation_title(cd[@"conversationId"], convTitle);
                e[@"conversationTitle"] = convTitle;
            }
            e[@"index"] = @(index);
            e[@"type"] = @(type);
            write_event_json(e);
        } @catch (NSException *ex) {
            log_line(@"[event-json] conversation error: %@", ex.reason ?: @"?");
        }
    }
}

typedef struct {
    const char *cls_name;
    const char *sel_name;
    const uintptr_t expected_offset;
} HookSpec;

static const HookSpec kSpecs[] = {
    {"DTMojoMessageService", "didUpdatedNewMessagesWithCid:newMessages:", 0x131ba50},
    {"DTConversationModel", "messageService:didUpdatedNewMessagesWithCid:newMessages:", 0x1c689d4},
    {"DTConversationListModel", "messageService:didUpdatedNewMessagesWithCid:newMessages:", 0x16092c0},
    {"DTConversationListModel", "addConversation:index:", 0x15fe540},
    {"DTConversationListModel", "updateConversation:type:index:", 0x1600298},
    {"DTMojoConversationService", "conversationDidDelete:", 0x2d96ec},
    {"DTConversationListModel", "conversationService:didDelete:", 0x16032a4},
    {"DTConversationListModel", "conversationService:conversationDidUpdatedLastMessageWithId:lastMessage:newIndex:rollback:", 0x16019d0},
    {"DTStreamLineListController", "conversationListModel:didAddedConversation:index:", 0x12d6960},
    {"DTStreamLineListController", "conversationListModel:didUpdatedConversation:type:index:", 0x12d7a24},
    {"DTStreamLineListController", "conversationListModel:didDeleteConversation:index:", 0x12d7dd0},
    {"DTChatConversationListController", "conversationListModel:didAddedConversation:index:", 0x1330aec},
    {"DTChatConversationListController", "conversationListModel:didUpdatedConversation:type:index:", 0x1330be8},
    {"DTChatConversationListController", "conversationListModel:didDisbandConversation:index:fromRemote:", 0x1331040},
    {"DTChatConversationListController", "conversationListModel:didKickOutConversation:index:", 0x13312a4},
};

#define HOOK_COUNT (sizeof(kSpecs) / sizeof(kSpecs[0]))
static void *g_orig[HOOK_COUNT];
static int g_installed[HOOK_COUNT];
static int g_done = 0;

static uintptr_t find_main_header(void) {
    uint32_t count = _dyld_image_count();
    for (uint32_t i = 0; i < count; i++) {
        const char *name = _dyld_get_image_name(i);
        if (name && strstr(name, "/DingTalk") != NULL && strstr(name, ".app/Contents/MacOS/DingTalk") != NULL) {
            return (uintptr_t)_dyld_get_image_header(i);
        }
    }
    for (uint32_t i = 0; i < count; i++) {
        const char *name = _dyld_get_image_name(i);
        if (name && strstr(name, "/DingTalk") != NULL) {
            return (uintptr_t)_dyld_get_image_header(i);
        }
    }
    return (uintptr_t)_dyld_get_image_header(0);
}

static void hook_msg_service(id self, SEL _cmd, id cid, id newMessages) {
    log_line(@"[event] msg.service cid=%@ title=%@ newMessages=%@", safe_desc(cid), lookup_conversation_title(cid) ?: @"-", messages_summary(newMessages));
    emit_messages_event(@"msg.service", cid, newMessages, nil);
    ((void (*)(id, SEL, id, id))g_orig[0])(self, _cmd, cid, newMessages);
}

static void hook_msg_conv_model(id self, SEL _cmd, id service, id cid, id newMessages) {
    log_line(@"[event] msg.convModel cid=%@ title=%@ newMessages=%@", safe_desc(cid), lookup_conversation_title(cid) ?: @"-", messages_summary(newMessages));
    emit_messages_event(@"msg.convModel", cid, newMessages, prop_obj(self, "conversation"));
    ((void (*)(id, SEL, id, id, id))g_orig[1])(self, _cmd, service, cid, newMessages);
}

static void hook_msg_conv_list_model(id self, SEL _cmd, id service, id cid, id newMessages) {
    log_line(@"[event] msg.convListModel cid=%@ title=%@ newMessages=%@", safe_desc(cid), lookup_conversation_title(cid) ?: @"-", messages_summary(newMessages));
    emit_messages_event(@"msg.convListModel", cid, newMessages, nil);
    ((void (*)(id, SEL, id, id, id))g_orig[2])(self, _cmd, service, cid, newMessages);
}

static BOOL hook_add_conv(id self, SEL _cmd, id conv, long long index) {
    log_line(@"[event] conv.add conversation=%@ index=%lld", conversation_summary(conv), index);
    emit_conversation_event(@"conv.add", conv, index, 0);
    return ((BOOL (*)(id, SEL, id, long long))g_orig[3])(self, _cmd, conv, index);
}

static void hook_update_conv(id self, SEL _cmd, id conv, long long type, long long index) {
    log_line(@"[event] conv.update conversation=%@ type=%lld index=%lld", conversation_summary(conv), type, index);
    emit_conversation_event(@"conv.update", conv, index, type);
    ((void (*)(id, SEL, id, long long, long long))g_orig[4])(self, _cmd, conv, type, index);
}

static void hook_conversation_did_delete(id self, SEL _cmd, id arg) {
    log_line(@"[event] conv.conversationDidDelete arg=%@", conversation_summary(arg));
    ((void (*)(id, SEL, id))g_orig[5])(self, _cmd, arg);
}

static void hook_list_model_did_delete(id self, SEL _cmd, id service, id cid) {
    log_line(@"[event] conv.listModelDidDelete cid=%@ title=%@", safe_desc(cid), lookup_conversation_title(cid) ?: @"-");
    ((void (*)(id, SEL, id, id))g_orig[6])(self, _cmd, service, cid);
}

static id resolve_full_message_for_last(id cid, id lastMessage) {
    if (!cid || !lastMessage) return nil;
    NSString *midStr = prop_string(lastMessage, "messageId");
    long long mid = midStr.length ? [midStr longLongValue] : 0;
    if (mid <= 0) return nil;
    Class cls = NSClassFromString(@"DTMojoMessageService");
    SEL sharedSel = NSSelectorFromString(@"sharedService");
    SEL getSel = NSSelectorFromString(@"getMessage:mid:");
    if (!cls || !class_getClassMethod(cls, sharedSel) || !class_getInstanceMethod(cls, getSel)) return nil;
    @try {
        id svc = ((id (*)(id, SEL))objc_msgSend)((id)cls, sharedSel);
        if (!svc) return nil;
        id msg = ((id (*)(id, SEL, id, long long))objc_msgSend)(svc, getSel, cid, mid);
        if (!msg) return nil;
        NSString *localId = prop_string(msg, "localId");
        if (!localId.length) return nil;
        return msg;
    } @catch (NSException *ex) {
        log_line(@"[event] lastMessage resolve failed cid=%@ mid=%lld reason=%@",
                 safe_desc(cid), mid, ex.reason ?: @"?");
        return nil;
    }
}

static void hook_last_message_updated(id self, SEL _cmd, id service, id cid, id lastMessage, long long newIndex, BOOL rollback) {
    NSString *eventTitle = lookup_conversation_title(cid) ?: @"-";
    log_line(@"[event] conv.lastMessageUpdated cid=%@ title=%@ lastMessage=%@ newIndex=%lld rollback=%d",
             safe_desc(cid), eventTitle, message_summary(lastMessage), newIndex, rollback);
    id fullMessage = nil;
    id selfFlag = prop_obj(lastMessage, "isSelf");
    if ([selfFlag respondsToSelector:@selector(boolValue)] && [selfFlag boolValue]) {
        fullMessage = resolve_full_message_for_last(cid, lastMessage);
    }
    if (fullMessage) {
        log_line(@"[event] lastMessage resolved full cid=%@ title=%@ localId=%@ messageId=%@",
                 safe_desc(cid), eventTitle, prop_string(fullMessage, "localId") ?: @"?",
                 prop_string(fullMessage, "messageId") ?: @"?");
        emit_messages_event(@"msg.service", cid, @[fullMessage], nil);
    } else {
        emit_last_message_event(@"conv.lastMessageUpdated", cid, lastMessage, newIndex, rollback);
    }
    ((void (*)(id, SEL, id, id, id, long long, BOOL))g_orig[7])(self, _cmd, service, cid, lastMessage, newIndex, rollback);
}

static void hook_did_added(id self, SEL _cmd, id model, id conv, long long index) {
    log_line(@"[event] delegate.added cls=%@ conversation=%@ index=%lld",
             NSStringFromClass([self class]), conversation_summary(conv), index);
    ((void (*)(id, SEL, id, id, long long))g_orig[8])(self, _cmd, model, conv, index);
}

static void hook_did_updated(id self, SEL _cmd, id model, id conv, long long type, long long index) {
    log_line(@"[event] delegate.updated cls=%@ conversation=%@ type=%lld index=%lld",
             NSStringFromClass([self class]), conversation_summary(conv), type, index);
    ((void (*)(id, SEL, id, id, long long, long long))g_orig[9])(self, _cmd, model, conv, type, index);
}

static void hook_did_deleted(id self, SEL _cmd, id model, id conv, long long index) {
    log_line(@"[event] delegate.deleted cls=%@ conversation=%@ index=%lld",
             NSStringFromClass([self class]), conversation_summary(conv), index);
    ((void (*)(id, SEL, id, id, long long))g_orig[10])(self, _cmd, model, conv, index);
}

static void hook_chat_added(id self, SEL _cmd, id model, id conv, long long index) {
    log_line(@"[event] delegate.chat.added cls=%@ conversation=%@ index=%lld",
             NSStringFromClass([self class]), conversation_summary(conv), index);
    ((void (*)(id, SEL, id, id, long long))g_orig[11])(self, _cmd, model, conv, index);
}

static void hook_chat_updated(id self, SEL _cmd, id model, id conv, long long type, long long index) {
    log_line(@"[event] delegate.chat.updated cls=%@ conversation=%@ type=%lld index=%lld",
             NSStringFromClass([self class]), conversation_summary(conv), type, index);
    ((void (*)(id, SEL, id, id, long long, long long))g_orig[12])(self, _cmd, model, conv, type, index);
}

static void hook_chat_disband(id self, SEL _cmd, id model, id conv, long long index, BOOL fromRemote) {
    log_line(@"[event] delegate.disband cls=%@ conversation=%@ index=%lld fromRemote=%d",
             NSStringFromClass([self class]), conversation_summary(conv), index, fromRemote);
    ((void (*)(id, SEL, id, id, long long, BOOL))g_orig[13])(self, _cmd, model, conv, index, fromRemote);
}

static void hook_chat_kickout(id self, SEL _cmd, id model, id conv, long long index) {
    log_line(@"[event] delegate.kickout cls=%@ conversation=%@ index=%lld",
             NSStringFromClass([self class]), conversation_summary(conv), index);
    ((void (*)(id, SEL, id, id, long long))g_orig[14])(self, _cmd, model, conv, index);
}



static void try_install_hooks(void) {
    if (g_done) return;
    void *impls[HOOK_COUNT] = {
        (void *)hook_msg_service,
        (void *)hook_msg_conv_model,
        (void *)hook_msg_conv_list_model,
        (void *)hook_add_conv,
        (void *)hook_update_conv,
        (void *)hook_conversation_did_delete,
        (void *)hook_list_model_did_delete,
        (void *)hook_last_message_updated,
        (void *)hook_did_added,
        (void *)hook_did_updated,
        (void *)hook_did_deleted,
        (void *)hook_chat_added,
        (void *)hook_chat_updated,
        (void *)hook_chat_disband,
        (void *)hook_chat_kickout,
    };
    uintptr_t header = find_main_header();
    int all_done = 1;
    for (size_t i = 0; i < HOOK_COUNT; i++) {
        if (g_installed[i]) continue;
        Class cls = objc_getClass(kSpecs[i].cls_name);
        SEL sel = cls ? sel_registerName(kSpecs[i].sel_name) : NULL;
        Method m = cls ? class_getInstanceMethod(cls, sel) : NULL;
        if (!m) { all_done = 0; continue; }
        IMP imp = method_getImplementation(m);
        uintptr_t off = (uintptr_t)imp - header;
        log_line(@"[verify] %@ %@ imp=%p off=0x%lx expected=0x%lx %@",
                 @(kSpecs[i].cls_name), @(kSpecs[i].sel_name), (void *)imp,
                 (unsigned long)off, (unsigned long)kSpecs[i].expected_offset,
                 off == kSpecs[i].expected_offset ? @"MATCH" : @"DIFF");
        g_orig[i] = (void *)imp;
        method_setImplementation(m, (IMP)impls[i]);
        g_installed[i] = 1;
        log_line(@"[hook] installed %@ %@", @(kSpecs[i].cls_name), @(kSpecs[i].sel_name));
    }
    if (all_done) {
        g_done = 1;
        log_line(@"[ready] all %zu hooks installed; waiting for events", HOOK_COUNT);
    } else {
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.5 * NSEC_PER_SEC)),
                       dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
            try_install_hooks();
        });
    }
}


static NSString *g_self_send_dir = nil;

static void self_send_write_result(NSString *base, NSDictionary *result) {
    if (!g_self_send_dir || !base.length) return;
    NSData *data = [NSJSONSerialization dataWithJSONObject:result options:0 error:nil];
    if (!data) return;
    NSString *path = [g_self_send_dir stringByAppendingPathComponent:
                      [base stringByAppendingPathExtension:@"result"]];
    [data writeToFile:path options:NSDataWritingAtomic error:nil];
    log_line(@"[self-send] result %@ %@", base,
             [result[@"ok"] boolValue] ? @"ok" : (result[@"error"] ?: @"failed"));
}

static void self_send_handle_file(NSString *path) {
    NSString *name = [path lastPathComponent];
    NSString *base = [name stringByDeletingPathExtension];
    NSData *data = [NSData dataWithContentsOfFile:path];
    [[NSFileManager defaultManager] removeItemAtPath:path error:nil];
    id parsed = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
    if (![parsed isKindOfClass:[NSDictionary class]]) {
        self_send_write_result(base, @{@"ok": @NO, @"error": @"发送请求格式异常"});
        return;
    }
    NSString *cid = parsed[@"cid"];
    NSString *text = parsed[@"text"];
    if (![cid isKindOfClass:[NSString class]] || !cid.length ||
        ![text isKindOfClass:[NSString class]] || !text.length) {
        self_send_write_result(base, @{@"ok": @NO, @"error": @"发送请求缺少 cid 或 text"});
        return;
    }
    log_line(@"[self-send] request cid=%@ len=%lu", clip(cid, 40), (unsigned long)text.length);
    dispatch_async(dispatch_get_main_queue(), ^{
        Class cls = NSClassFromString(@"DTMojoMessageService");
        SEL sharedSel = NSSelectorFromString(@"sharedService");
        SEL sendSel = NSSelectorFromString(@"sendTextMessage:withCid:completionHandler:");
        if (!cls || !class_getClassMethod(cls, sharedSel) || !class_getInstanceMethod(cls, sendSel)) {
            self_send_write_result(base, @{@"ok": @NO, @"error": @"客户端缺少 sendTextMessage:withCid:completionHandler: 接口"});
            return;
        }
        @try {
            id svc = ((id (*)(id, SEL))objc_msgSend)((id)cls, sharedSel);
            if (!svc) {
                self_send_write_result(base, @{@"ok": @NO, @"error": @"DTMojoMessageService 实例为空"});
                return;
            }
            __block BOOL done = NO;
            void (^finish)(BOOL, NSString *) = ^(BOOL ok, NSString *error) {
                if (done) return;
                done = YES;
                if (ok) {
                    self_send_write_result(base, @{@"ok": @YES});
                } else {
                    self_send_write_result(base, @{@"ok": @NO, @"error": error ?: @"发送失败"});
                }
            };
            void (^completion)(id, id) = ^(id first, id second) {
                id firstObj = first == (id)[NSNull null] ? nil : first;
                id secondObj = second == (id)[NSNull null] ? nil : second;
                log_line(@"[self-send] callback first=%@ second=%@",
                         firstObj ? NSStringFromClass([firstObj class]) : @"nil",
                         secondObj ? NSStringFromClass([secondObj class]) : @"nil");
                NSError *error = nil;
                if ([firstObj isKindOfClass:[NSError class]]) error = firstObj;
                if ([secondObj isKindOfClass:[NSError class]]) error = error ?: secondObj;
                id message = nil;
                if (!error) {
                    message = firstObj ?: secondObj;
                }
                if (message && !error) {
                    finish(YES, nil);
                    return;
                }
                finish(NO, error ? (error.localizedDescription ?: @"客户端返回发送错误")
                                 : @"客户端未返回已发送消息");
            };
            ((void (*)(id, SEL, id, id, id))objc_msgSend)(svc, sendSel, text, cid, [completion copy]);
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(25 * NSEC_PER_SEC)),
                           dispatch_get_main_queue(), ^{
                finish(NO, @"客户端发送回调超时");
            });
        } @catch (NSException *ex) {
            self_send_write_result(base, @{@"ok": @NO, @"error": ex.reason ?: @"发送异常"});
        }
    });
}

static void *self_send_thread(void *arg) {
    (void)arg;
    @autoreleasepool {
        [[NSFileManager defaultManager] createDirectoryAtPath:g_self_send_dir
                                 withIntermediateDirectories:YES
                                                  attributes:@{NSFilePosixPermissions: @(0700)}
                                                       error:nil];
    }
    for (;;) {
        @autoreleasepool {
            NSArray<NSString *> *names = [[NSFileManager defaultManager]
                contentsOfDirectoryAtPath:g_self_send_dir error:nil];
            for (NSString *name in names) {
                if (![name.pathExtension isEqualToString:@"json"]) continue;
                self_send_handle_file([g_self_send_dir stringByAppendingPathComponent:name]);
            }
        }
        usleep(100 * 1000);
    }
    return NULL;
}

static NSMutableDictionary<NSString *, NSString *> *g_conv_titles = nil;

static void cache_conversation_title(NSString *cid, NSString *title) {
    if (![cid isKindOfClass:[NSString class]] || !cid.length ||
        ![title isKindOfClass:[NSString class]] || !title.length) return;
    pthread_mutex_lock(&g_lock);
    if (!g_conv_titles) g_conv_titles = [NSMutableDictionary dictionary];
    if (g_conv_titles.count >= 5000) [g_conv_titles removeAllObjects];
    g_conv_titles[cid] = title;
    pthread_mutex_unlock(&g_lock);
}

static NSString *lookup_conversation_title(NSString *cid) {
    if (![cid isKindOfClass:[NSString class]] || !cid.length) return nil;
    pthread_mutex_lock(&g_lock);
    NSString *cached = g_conv_titles[cid];
    pthread_mutex_unlock(&g_lock);
    if (cached.length) return cached;
    Class cls = NSClassFromString(@"DTMojoConversationService");
    SEL sharedSel = NSSelectorFromString(@"sharedService");
    SEL sel = NSSelectorFromString(@"conversationByCid:");
    if (!cls || !class_getClassMethod(cls, sharedSel) || !class_getInstanceMethod(cls, sel)) return nil;
    NSString *title = nil;
    @try {
        id svc = ((id (*)(id, SEL))objc_msgSend)((id)cls, sharedSel);
        id conv = svc ? ((id (*)(id, SEL, id))objc_msgSend)(svc, sel, cid) : nil;
        if (conv) {
            title = prop_string(conv, "title");
            if (!title.length) title = prop_string(conv, "displayTitle");
        }
    } @catch (NSException *ex) {
        title = nil;
    }
    if (title.length) cache_conversation_title(cid, title);
    return title.length ? title : nil;
}

__attribute__((constructor))
static void dt_monitor_init(void) {
    log_line(@"[monitor] loaded pid=%d", getpid());
    const char *sendDir = getenv("DT_SELF_SEND_DIR");
    g_self_send_dir = @((sendDir && sendDir[0]) ? sendDir : "/tmp/dingtalk-hook-self-send");
    pthread_t sendThread;
    if (pthread_create(&sendThread, NULL, self_send_thread, NULL) == 0) {
        pthread_detach(sendThread);
    }
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1.0 * NSEC_PER_SEC)),
                   dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        try_install_hooks();
    });
}
