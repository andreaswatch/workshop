import React from "react";
import { ChevronRight } from "lucide-react";

export interface BreadcrumbItem {
  label: string;
  onClick?: () => void;
  title?: string;
}

interface EditorBreadcrumbBarProps {
  icon?: React.ReactNode;
  crumbs: BreadcrumbItem[];
  dirty?: boolean;
  badges?: React.ReactNode;
  actions?: React.ReactNode;
}

/**
 * Unified top breadcrumb & action bar rendered at the very top of every editor tab
 * (Workshop Editor, SolidCraft 3D, and drop-in iframe plugins).
 */
export const EditorBreadcrumbBar: React.FC<EditorBreadcrumbBarProps> = ({
  icon,
  crumbs,
  dirty,
  badges,
  actions,
}) => {
  return (
    <div className="editor-breadcrumb-bar">
      <div className="explorer-breadcrumbs" aria-label="Breadcrumb">
        {icon && <span className="crumb-leading-icon">{icon}</span>}
        {crumbs.map((c, idx) => (
          <React.Fragment key={`${idx}-${c.label}`}>
            {idx > 0 && <ChevronRight size={13} color="var(--text-muted)" style={{ flexShrink: 0 }} />}
            {c.onClick ? (
              <button className="crumb-btn" onClick={c.onClick} title={c.title || c.label}>
                {c.label}
              </button>
            ) : (
              <span className="crumb-current" title={c.title || c.label}>
                {c.label}
              </span>
            )}
          </React.Fragment>
        ))}
        {dirty && <span className="crumb-dirty">● modified</span>}
        {badges && <div className="crumb-badges">{badges}</div>}
      </div>

      {actions && (
        <div className="plugin-toolbar-group" style={{ flexShrink: 0 }}>
          {actions}
        </div>
      )}
    </div>
  );
};
