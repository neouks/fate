"use client";

import * as React from "react";

import Link from "next/link";
import { usePathname } from "next/navigation";

import { PlusIcon, Settings2 } from "lucide-react";
import { useShallow } from "zustand/react/shallow";

import { openTaskLauncher } from "@/components/task-launcher-host";
import { FateBrand } from "@/components/fate-brand";
import { Button } from "@/components/ui/button";
import { Sidebar, SidebarFooter, SidebarHeader, SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebar } from "@/components/ui/sidebar";
import { openSystemSettings } from "@/lib/system-settings";
import { sidebarItems } from "@/navigation/sidebar/sidebar-items";
import { usePreferencesStore } from "@/stores/preferences/preferences-provider";

import { NavMain } from "./nav-main";

export function AppSidebar({ ...props }: React.ComponentProps<typeof Sidebar>) {
  const pathname = usePathname();
  const { setOpenMobile } = useSidebar();
  React.useEffect(() => {
    if (pathname) setOpenMobile(false);
  }, [pathname, setOpenMobile]);
  const { sidebarVariant, sidebarCollapsible, isSynced } = usePreferencesStore(
    useShallow((s) => ({
      sidebarVariant: s.sidebarVariant,
      sidebarCollapsible: s.sidebarCollapsible,
      isSynced: s.isSynced,
    })),
  );

  const variant = isSynced ? sidebarVariant : props.variant;
  const collapsible = isSynced ? sidebarCollapsible : props.collapsible;
  const closeMobile = () => setOpenMobile(false);

  return (
    <Sidebar {...props} variant={variant} collapsible={collapsible}>
      <SidebarHeader className="workbench-sidebar-header">
        <Link href="/dashboard" className="workbench-brand" aria-label="FATE 仪表盘" onNavigate={closeMobile}>
          <FateBrand />
        </Link>
        <Button
          type="button"
          size="sm"
          className="workbench-new-task"
          aria-label="新建任务"
          title="新建任务"
          aria-haspopup="dialog"
          onClick={() => {
            closeMobile();
            openTaskLauncher();
          }}
        >
          <PlusIcon data-icon="inline-start" />
          <span className="workbench-nav-label">新建任务</span>
        </Button>
      </SidebarHeader>
      <NavMain items={sidebarItems} onNavigate={closeMobile} />
      <SidebarFooter className="workbench-footer">
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton tooltip="系统设置" aria-label="系统设置" onClick={() => {
              closeMobile();
              openSystemSettings("settings");
            }}>
              <Settings2 />
              <span className="workbench-nav-label">系统设置</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  );
}
