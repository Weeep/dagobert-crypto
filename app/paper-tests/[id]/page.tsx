import PaperTests from "../PaperTests";

export default async function PaperTestPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <PaperTests id={id} />;
}
