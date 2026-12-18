// 提供项目根目录绝对路径，供 lib 下模块解析配置中的相对文件。
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const moduleDir = dirname(fileURLToPath(import.meta.url));
export const projectDir = resolve(moduleDir, '..');
