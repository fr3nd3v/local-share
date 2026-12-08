export const types = ['text', 'link', 'file', 'image', 'video', 'audio', 'code', 'note'] as const;
export const languages = [
  'auto',
  'plaintext',
  'javascript',
  'typescript',
  'python',
  'xml',
  'css',
  'json',
  'yaml',
  'bash',
  'powershell',
  'sql',
] as const;
export const validLink = (value: string) => {
  try {
    const url = new URL(value);
    return /^(https?):$/.test(url.protocol) && !url.username && !url.password;
  } catch {
    return false;
  }
};
