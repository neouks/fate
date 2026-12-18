"use client";

import { BindingMatrix } from "./binding-matrix";

export default function ToolAccessPanel({ initialCategory }: { initialCategory?: string }) {
  return <BindingMatrix initialCategory={initialCategory} />;
}
