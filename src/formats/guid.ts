import { randomBytes } from "node:crypto";

export function generateGuid(): string {
  return randomBytes(8).toString("hex").toUpperCase();
}
