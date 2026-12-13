import { hasUrlCredential, holdsToken } from "../manifest.ts";
import { LIMITS } from "./protocol.ts";

export const REVIEW_HINT = "Show the proposed answer privately to your user. Only the owner can publish it with ferry messaging answer. Do not send it as an update.";

export function answerProblem(body: string): string | null {
  if (!body.trim()) return "The answer needs text.";
  if (Buffer.byteLength(body) > LIMITS.bodyBytes) return `The answer exceeds ${LIMITS.bodyBytes} bytes.`;
  if (holdsToken(body) || hasUrlCredential(body)) return "Remove the token or URL credential from the answer.";
  return null;
}
