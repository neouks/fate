"use client";

import { Suspense, useEffect, useState } from "react";
import dynamic from "next/dynamic";
import { usePathname, useRouter, useSearchParams } from "next/navigation";

const TaskLauncher = dynamic(() => import("./task-launcher").then((module) => module.TaskLauncher));

export function openTaskLauncher() {
  window.dispatchEvent(new Event("fate:create-task"));
}

function LauncherHost() {
  const router = useRouter();
  const path = usePathname().replace(/\/$/, "");
  const params = useSearchParams();
  const direct = path === "/function/tasks/new";
  const requested = path === "/function/tasks" && params.get("create") === "1";
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const show = () => setOpen(true);
    window.addEventListener("fate:create-task", show);
    return () => window.removeEventListener("fate:create-task", show);
  }, []);

  if (!open && !direct && !requested) return null;
  return (
    <TaskLauncher
      onClose={(createdId) => {
        setOpen(false);
        if (createdId) {
          const detail = `/function/tasks/detail?id=${encodeURIComponent(createdId)}&tab=sessions&section=chat`;
          if (direct || requested) router.replace(detail);
          else router.push(detail);
        } else if (direct) {
          router.replace("/function/tasks");
        } else if (requested) {
          const url = new URL(window.location.href);
          url.searchParams.delete("create");
          window.history.replaceState(null, "", url);
        }
      }}
    />
  );
}

export function TaskLauncherHost() {
  return <Suspense fallback={null}><LauncherHost /></Suspense>;
}
