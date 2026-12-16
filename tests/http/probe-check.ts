export const hasClassRecord = (text: string, name: string): boolean => text.split("\n").includes(`## ${name}`);
