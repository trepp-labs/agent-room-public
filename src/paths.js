import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

export const defaultDataDir = () => process.env.DATA_DIR || path.join(ROOT, 'data');
