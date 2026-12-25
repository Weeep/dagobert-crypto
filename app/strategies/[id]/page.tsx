import StrategyDetails from "./StrategyDetails";

export default async function StrategyPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <StrategyDetails id={id} />;
}
