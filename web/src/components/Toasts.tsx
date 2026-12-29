import React from 'react';
import { AlertTriangle, CheckCircle2, Info, X, XCircle } from 'lucide-react';

export interface ToastMessage {
  id: string;
  tone: 'ok' | 'err' | 'warn' | 'info';
  title: string;
  detail?: string;
}

const TONE_COLOR: Record<ToastMessage['tone'], string> = {
  ok: '#42A379',
  err: '#CF5555',
  warn: '#D69036',
  info: '#A6A49C'
};

export const ToastStack: React.FC<{
  toasts: ToastMessage[];
  onDismiss: (id: string) => void;
}> = ({ toasts, onDismiss }) => {
  if (toasts.length === 0) return null;
  return (
    <div className="toast-stack" role="status" aria-live="polite">
      {toasts.map((t) => {
        const Icon =
          t.tone === 'ok'
            ? CheckCircle2
            : t.tone === 'err'
              ? XCircle
              : t.tone === 'warn'
                ? AlertTriangle
                : Info;
        return (
          <div key={t.id} className={`toast ${t.tone}`}>
            <Icon
              size={14}
              color={TONE_COLOR[t.tone]}
              style={{ flexShrink: 0, marginTop: 2 }}
            />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontWeight: 500, color: '#EFEEEA' }}>{t.title}</div>
              {t.detail && (
                <div
                  style={{
                    color: '#A6A49C',
                    fontSize: 11,
                    marginTop: 2,
                    fontFamily: "var(--font-mono)"
                  }}
                >
                  {t.detail}
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={() => onDismiss(t.id)}
              aria-label="Dismiss notification"
              style={{
                background: 'transparent',
                border: 'none',
                color: '#6F6D66',
                cursor: 'pointer',
                padding: 2,
                lineHeight: 0
              }}
            >
              <X size={12} />
            </button>
          </div>
        );
      })}
    </div>
  );
};
