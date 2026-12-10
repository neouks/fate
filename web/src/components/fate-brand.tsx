import Image from "next/image";

/** Shared mark and wordmark for the workbench and standalone conversations. */
export function FateBrand() {
  return <><Image src="/fate-icon.svg" alt="" width={28} height={28} unoptimized /><span className="workbench-nav-label">FATE</span></>;
}
