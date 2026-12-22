// Which text is it: enough to know a transcript again without keeping it.
import { createHash } from 'node:crypto';
export const textHash = (text: string): string => createHash('sha256').update(text).digest('hex');
