"use client";

import * as React from "react";

import Image from "next/image";
import Link from "next/link";
import { usePathname } from "next/navigation";

import { PlusIcon, Settings2, Search } from "lucide-react";
import { useShallow } from "zustand/react/shallow";

import { MessageSearch } from "@/components/message-search";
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
          <Image src="/fate-icon.svg" alt="" width={28} height={28} unoptimized />
          <span className="workbench-nav-label">FATE</span>
        </Link>
        <Button asChild size="sm" className="workbench-new-task">
          <Link href="/function/tasks/new" aria-label="新建任务" title="新建任务" onNavigate={closeMobile}>
            <PlusIcon data-icon="inline-start" />
            <span className="workbench-nav-label">新建任务</span>
          </Link>
        </Button>
      </SidebarHeader>
      <NavMain items={sidebarItems} onNavigate={closeMobile} />
      <SidebarFooter className="workbench-footer">
        <SidebarMenu>
          <SidebarMenuItem>
            <MessageSearch defaultScope="all" onNavigate={closeMobile} trigger={<SidebarMenuButton tooltip="搜索消息" aria-label="搜索对话消息"><Search /><span className="workbench-nav-label">搜索消息</span></SidebarMenuButton>} />
          </SidebarMenuItem>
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
