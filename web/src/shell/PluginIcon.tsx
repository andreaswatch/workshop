import React from "react";
import {
  Box,
  Cpu,
  FileCode2,
  FolderTree,
  House,
  LayoutGrid,
  MessageSquare,
  Printer,
  Puzzle,
  Sparkles,
  Terminal,
  Wrench,
} from "lucide-react";

export const PluginIcon: React.FC<{ icon?: string; size?: number }> = ({ icon, size = 18 }) => {
  switch (icon) {
    case "home":
      return <House size={size} />;
    case "wrench":
      return <Wrench size={size} />;
    case "folder-tree":
      return <FolderTree size={size} />;
    case "box":
      return <Box size={size} />;
    case "cpu":
      return <Cpu size={size} />;
    case "printer":
      return <Printer size={size} />;
    case "code":
      return <FileCode2 size={size} />;
    case "terminal":
      return <Terminal size={size} />;
    case "grid":
      return <LayoutGrid size={size} />;
    case "sparkles":
      return <Sparkles size={size} />;
    case "message-square":
      return <MessageSquare size={size} />;
    default:
      return <Puzzle size={size} />;
  }
};
