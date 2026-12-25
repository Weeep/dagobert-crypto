export type StrategyPaperTest = {
  id: string;
  name: string;
  status: string;
  strategyVersionId: string;
};

export async function listStrategyPaperTests(): Promise<StrategyPaperTest[]> {
  const response = await fetch("/api/paper-tests", { cache: "no-store" });
  if (!response.ok) throw new Error("Could not load paper tests.");
  const body: { tests: StrategyPaperTest[] } = await response.json();
  return body.tests.filter((test) => test.status !== "ARCHIVED");
}

export function strategyDisplayName(name: string) {
  return name.split(/\s*·\s*workbench\b/i, 1)[0].trim();
}
