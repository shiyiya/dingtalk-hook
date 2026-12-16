// 测试副本诊断注入库：只用于隔离副本动态核对类/方法/偏移，并记录回调事件。
// 不修改原客户端。通过 DYLD_INSERT_LIBRARIES 加载到临时副本。
#import <Foundation/Foundation.h>
#import <objc/runtime.h>
#import <objc/message.h>
#import <mach-o/dyld.h>
#import <dlfcn.h>
#import <pthread.h>
#import <unistd.h>
#import <stdarg.h>

static FILE *g_log = NULL;
static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;

static void log_line(NSString *fmt, ...) {
    if (!g_log) {
        g_log = fopen("/tmp/dt_probe.log", "a");
        if (!g_log) return;
    }
    va_list ap;
    va_start(ap, fmt);
    NSString *msg = [[NSString alloc] initWithFormat:fmt arguments:ap];
    va_end(ap);
    pthread_mutex_lock(&g_lock);
    fprintf(g_log, "%s\n", msg.UTF8String);
    fflush(g_log);
    pthread_mutex_unlock(&g_lock);
}

static NSString *safe_desc(id obj) {
    if (!obj) return @"nil";
    if ([obj isKindOfClass:[NSString class]]) return [NSString stringWithFormat:@"\"%@\"", obj];
    if ([obj isKindOfClass:[NSArray class]]) {
        NSArray *arr = obj;
        return [NSString stringWithFormat:@"NSArray(count=%lu)", (unsigned long)arr.count];
    }
    if ([obj isKindOfClass:[NSNumber class]]) return [obj description];
    return [NSString stringWithFormat:@"<%@:%p>", NSStringFromClass([obj class]), obj];
}

static NSString *msg_summary(id arr) {
    if (!arr) return @"nil";
    if (![arr isKindOfClass:[NSArray class]]) return safe_desc(arr);
    NSArray *a = arr;
    if (a.count == 0) return @"NSArray(count=0)";
    id first = a.firstObject;
    NSMutableString *s = [NSMutableString stringWithFormat:@"NSArray(count=%lu, first=%@", (unsigned long)a.count, NSStringFromClass([first class])];
    if ([first respondsToSelector:sel_registerName("messageId")]) {
        id v = ((id (*)(id, SEL))objc_msgSend)(first, sel_registerName("messageId"));
        [s appendFormat:@", messageId=%@", safe_desc(v)];
    }
    if ([first respondsToSelector:sel_registerName("conversationId")]) {
        id v = ((id (*)(id, SEL))objc_msgSend)(first, sel_registerName("conversationId"));
        [s appendFormat:@", conversationId=%@", safe_desc(v)];
    }
    [s appendString:@")"];
    return s;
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

static uintptr_t find_main_header(void) {
    uint32_t count = _dyld_image_count();
    for (uint32_t i = 0; i < count; i++) {
        const char *name = _dyld_get_image_name(i);
        if (name && strstr(name, "/DingTalk") != NULL) {
            return (uintptr_t)_dyld_get_image_header(i);
        }
    }
    return (uintptr_t)_dyld_get_image_header(0);
}

static void *g_orig[sizeof(kSpecs) / sizeof(kSpecs[0])];

static void hook_msg_service(id self, SEL _cmd, id cid, id newMessages) {
    log_line(@"[event] msg.service cid=%@ newMessages=%@", safe_desc(cid), msg_summary(newMessages));
    ((void (*)(id, SEL, id, id))g_orig[0])(self, _cmd, cid, newMessages);
}

static void hook_msg_conv_model(id self, SEL _cmd, id service, id cid, id newMessages) {
    log_line(@"[event] msg.convModel cid=%@ newMessages=%@", safe_desc(cid), msg_summary(newMessages));
    ((void (*)(id, SEL, id, id, id))g_orig[1])(self, _cmd, service, cid, newMessages);
}

static void hook_msg_conv_list_model(id self, SEL _cmd, id service, id cid, id newMessages) {
    log_line(@"[event] msg.convListModel cid=%@ newMessages=%@", safe_desc(cid), msg_summary(newMessages));
    ((void (*)(id, SEL, id, id, id))g_orig[2])(self, _cmd, service, cid, newMessages);
}

static BOOL hook_add_conv(id self, SEL _cmd, id conv, long long index) {
    log_line(@"[event] conv.add conv=%@ index=%lld", safe_desc(conv), index);
    return ((BOOL (*)(id, SEL, id, long long))g_orig[3])(self, _cmd, conv, index);
}

static void hook_update_conv(id self, SEL _cmd, id conv, long long type, long long index) {
    log_line(@"[event] conv.update conv=%@ type=%lld index=%lld", safe_desc(conv), type, index);
    ((void (*)(id, SEL, id, long long, long long))g_orig[4])(self, _cmd, conv, type, index);
}

static void hook_conversation_did_delete(id self, SEL _cmd, id arg) {
    log_line(@"[event] conv.conversationDidDelete arg=%@", safe_desc(arg));
    ((void (*)(id, SEL, id))g_orig[5])(self, _cmd, arg);
}

static void hook_list_model_did_delete(id self, SEL _cmd, id service, id cid) {
    log_line(@"[event] conv.listModelDidDelete cid=%@", safe_desc(cid));
    ((void (*)(id, SEL, id, id))g_orig[6])(self, _cmd, service, cid);
}

static void hook_last_message_updated(id self, SEL _cmd, id service, id cid, id lastMessage, long long newIndex, BOOL rollback) {
    log_line(@"[event] conv.lastMessageUpdated cid=%@ lastMessage=%@ newIndex=%lld rollback=%d",
             safe_desc(cid), safe_desc(lastMessage), newIndex, rollback);
    ((void (*)(id, SEL, id, id, id, long long, BOOL))g_orig[7])(self, _cmd, service, cid, lastMessage, newIndex, rollback);
}

static void hook_did_added(id self, SEL _cmd, id model, id conv, long long index) {
    log_line(@"[event] delegate.added cls=%@ conv=%@ index=%lld", NSStringFromClass([self class]), safe_desc(conv), index);
    ((void (*)(id, SEL, id, id, long long))g_orig[8])(self, _cmd, model, conv, index);
}

static void hook_did_updated(id self, SEL _cmd, id model, id conv, long long type, long long index) {
    log_line(@"[event] delegate.updated cls=%@ conv=%@ type=%lld index=%lld", NSStringFromClass([self class]), safe_desc(conv), type, index);
    ((void (*)(id, SEL, id, id, long long, long long))g_orig[9])(self, _cmd, model, conv, type, index);
}

static void hook_did_deleted(id self, SEL _cmd, id model, id conv, long long index) {
    log_line(@"[event] delegate.deleted cls=%@ conv=%@ index=%lld", NSStringFromClass([self class]), safe_desc(conv), index);
    ((void (*)(id, SEL, id, id, long long))g_orig[10])(self, _cmd, model, conv, index);
}

static void hook_chat_added(id self, SEL _cmd, id model, id conv, long long index) {
    log_line(@"[event] delegate.chat.added cls=%@ index=%lld", NSStringFromClass([self class]), index);
    ((void (*)(id, SEL, id, id, long long))g_orig[11])(self, _cmd, model, conv, index);
}

static void hook_chat_updated(id self, SEL _cmd, id model, id conv, long long type, long long index) {
    log_line(@"[event] delegate.chat.updated cls=%@ type=%lld index=%lld", NSStringFromClass([self class]), type, index);
    ((void (*)(id, SEL, id, id, long long, long long))g_orig[12])(self, _cmd, model, conv, type, index);
}

static void hook_chat_disband(id self, SEL _cmd, id model, id conv, long long index, BOOL fromRemote) {
    log_line(@"[event] delegate.disband cls=%@ index=%lld fromRemote=%d", NSStringFromClass([self class]), index, fromRemote);
    ((void (*)(id, SEL, id, id, long long, BOOL))g_orig[13])(self, _cmd, model, conv, index, fromRemote);
}

static void hook_chat_kickout(id self, SEL _cmd, id model, id conv, long long index) {
    log_line(@"[event] delegate.kickout cls=%@ index=%lld", NSStringFromClass([self class]), index);
    ((void (*)(id, SEL, id, id, long long))g_orig[14])(self, _cmd, model, conv, index);
}

static void install_hooks(void) {
    uintptr_t header = find_main_header();
    log_line(@"[probe] main_header=0x%lx image_count=%u", (unsigned long)header, _dyld_image_count());
    void *impls[] = {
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
    size_t n = sizeof(kSpecs) / sizeof(kSpecs[0]);
    for (size_t i = 0; i < n; i++) {
        Class cls = objc_getClass(kSpecs[i].cls_name);
        if (!cls) {
            log_line(@"[verify] MISSING_CLASS %s", kSpecs[i].cls_name);
            continue;
        }
        SEL sel = sel_registerName(kSpecs[i].sel_name);
        Method m = class_getInstanceMethod(cls, sel);
        if (!m) {
            log_line(@"[verify] MISSING_METHOD %s %s", kSpecs[i].cls_name, kSpecs[i].sel_name);
            continue;
        }
        IMP imp = method_getImplementation(m);
        uintptr_t off = (uintptr_t)imp - header;
        log_line(@"[verify] %s %s imp=%p off=0x%lx expected=0x%lx %@",
                 kSpecs[i].cls_name, kSpecs[i].sel_name, (void *)imp,
                 (unsigned long)off, (unsigned long)kSpecs[i].expected_offset,
                 off == kSpecs[i].expected_offset ? @"MATCH" : @"DIFF");
        g_orig[i] = (void *)imp;
        method_setImplementation(m, (IMP)impls[i]);
        log_line(@"[hook] installed %s %s", kSpecs[i].cls_name, kSpecs[i].sel_name);
    }
}

__attribute__((constructor))
static void dt_probe_init(void) {
    log_line(@"[probe] dylib loaded pid=%d", getpid());
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(2 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
        install_hooks();
    });
}
