import { cutTo } from "./model.js";
import { decideAll, unreadable, type Control, type Decision, type DialogFacts, type PolicyCtx, type Verdict } from "./policy.js";

export type { Verdict };

const label = (c: Control) => (c.kind === "close" ? "title bar Close" : JSON.stringify(cutTo(c.name, 100)).slice(1, -1));

export function judge(d: DialogFacts, ctx?: PolicyCtx): { verdicts: Verdict[]; match: string } {
  const cannot = unreadable(d);
  if (!ctx) return { verdicts: d.buttons.map(() => "denied"), match: `none (${cannot ?? "not judged"})` };
  const controls: Control[] = [...d.buttons.map((name) => ({ kind: "button" as const, name })), { kind: "close" }];
  const got = decideAll(d, controls, ctx);
  const buttons = got.slice(0, d.buttons.length);
  const rule = (x: Decision) => (x.rule === "structure unknown" || x.rule === "unmatched" ? (cannot ?? x.why) : x.rule.startsWith("entry ") ? "register gate" : x.rule);
  const close = d.structure.known && d.structure.close;
  const present = close ? got : buttons;
  const allowed = present.flatMap((x, i) => (x.verdict === "allowed" ? [`${x.rule} (${label(controls[i])})`] : []));
  const others = [...new Set(present.filter((x) => x.verdict === "denied").map(rule))];
  const match = allowed.length ? `${allowed.join(", ")}${others.length ? `; others denied (${others.join(", ")})` : ""}` : `none (${rule(got[0])})`;
  return { verdicts: buttons.map((x) => x.verdict), match };
}
