import { SearchEngine } from "./search-engine.js";
import { PatternLibrary } from "../patterns/loader.js";

function memo<T>(make: (dir: string) => T): (dir: string) => T {
  const made = new Map<string, T>();
  return (dir) => {
    let value = made.get(dir);
    if (!value) made.set(dir, (value = make(dir)));
    return value;
  };
}

export const sharedSearchEngine = memo((dataDir) => new SearchEngine(dataDir));
export const sharedPatternLibrary = memo((patternsDir) => new PatternLibrary(patternsDir));
