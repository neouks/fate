import Image from "next/image";

export function FateMark({ size = 28 }: { size?: number }) {
  return <Image src="/fate-icon.svg" alt="" width={size} height={size} unoptimized />;
}

/** Shared mark and wordmark for the workbench and standalone conversations. */
export function FateBrand() {
  return (
    <>
      <FateMark />
      <span className="workbench-nav-label">FATE</span>
    </>
  );
}
