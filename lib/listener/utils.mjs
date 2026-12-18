// 提供监听模块共用的等待、去重集合/映射维护与字符串数组校验工具。
export function sleep(ms) {
  return new Promise(resolvePromise => setTimeout(resolvePromise, ms));
}

export function rememberSet(set, value, max = 5000) {
  if (set.size >= max && !set.has(value)) set.delete(set.values().next().value);
  set.add(value);
}

export function rememberMapEntry(map, key, value, max = 2000) {
  if (map.size >= max && !map.has(key)) map.delete(map.keys().next().value);
  map.set(key, value);
}

export function asStringArray(value, name) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item.trim())) {
    throw new Error(`${name} 必须是非空字符串数组`);
  }
  return value.map(item => item.trim());
}
