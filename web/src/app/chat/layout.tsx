import type { ReactNode } from "react";

import { AuthGate } from "@/components/auth-gate";

import "./chat.css";

export const metadata = { title: "Fate Chat · 独立对话" };

export default function ChatLayout({ children }: { children: ReactNode }) {
  return <AuthGate>{children}</AuthGate>;
}
