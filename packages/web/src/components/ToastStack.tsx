import React from 'react';
import { AlertTriangle, CheckCircle2, Info, X, XCircle } from 'lucide-react';

export type ToastKind = 'success' | 'error' | 'warning' | 'info';

export interface ToastItem {
  id: string;
  kind: ToastKind;
  title: string;
  detail?: string;
}

interface ToastStackProps {
  toasts: ToastItem[];
  onDismiss: (id: string) => void;
}

function renderIcon(kind: ToastKind) {
  switch (kind) {
    case 'success':
      return <CheckCircle2 size={16} color="var(--green)" style={{ flexShrink: 0, marginTop: 2 }} />;
    case 'error':
      return <XCircle size={16} color="var(--rose)" style={{ flexShrink: 0, marginTop: 2 }} />;
    case 'warning':
      return <AlertTriangle size={16} color="var(--amber)" style={{ flexShrink: 0, marginTop: 2 }} />;
    case 'info':
    default:
      return <Info size={16} color="var(--accent)" style={{ flexShrink: 0, marginTop: 2 }} />;
  }
}

export const ToastStack: React.FC<ToastStackProps> = ({ toasts, onDismiss }) => {
  if (toasts.length === 0) return null;

  return (
    <div className="toast-stack" role="region" aria-label="系统通知">
      {toasts.map((item) => (
        <div key={item.id} className={`toast-card ${item.kind}`}>
          {renderIcon(item.kind)}
          <div className="toast-content">
            <div className="toast-title">{item.title}</div>
            {item.detail && <div className="toast-detail">{item.detail}</div>}
          </div>
          <button
            type="button"
            className="toast-close"
            onClick={() => onDismiss(item.id)}
            aria-label="关闭通知"
          >
            <X size={14} />
          </button>
        </div>
      ))}
    </div>
  );
};
