import React, { useState } from 'react';
import { AlertTriangle, X } from 'lucide-react';

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  confirmTone?: 'primary' | 'danger';
  requireTextInput?: {
    label: string;
    placeholder: string;
    minLength?: number;
  };
  busy?: boolean;
  error?: string | null;
  onCancel: () => void;
  onConfirm: (textValue?: string) => void;
}

export const ConfirmDialog: React.FC<ConfirmDialogProps> = ({
  open,
  title,
  description,
  confirmLabel,
  confirmTone = 'primary',
  requireTextInput,
  busy = false,
  error = null,
  onCancel,
  onConfirm,
}) => {
  const [textValue, setTextValue] = useState('');

  if (!open) return null;

  const minLen = requireTextInput?.minLength ?? 3;
  const inputValid = !requireTextInput || textValue.trim().length >= minLen;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#040C18]/75 backdrop-blur-xs p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="confirm-dialog-title"
    >
      <div className="bg-[#0F2740] border border-[#36A8B9]/30 rounded-xl max-w-md w-full p-6 space-y-5 shadow-2xl">
        <div className="flex items-start justify-between gap-4">
          <div className="flex items-start gap-3">
            <div
              className={`w-9 h-9 rounded-lg flex items-center justify-center shrink-0 ${
                confirmTone === 'danger'
                  ? 'bg-rose-500/15 text-rose-400 border border-rose-500/25'
                  : 'bg-[#00D9E8]/12 text-[#00D9E8] border border-[#00D9E8]/25'
              }`}
            >
              <AlertTriangle className="w-4 h-4" />
            </div>
            <div className="space-y-1">
              <h3 id="confirm-dialog-title" className="text-base font-semibold text-white">
                {title}
              </h3>
              <p className="text-xs leading-relaxed text-[#9BB7D0]">{description}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              setTextValue('');
              onCancel();
            }}
            aria-label="Close dialog"
            className="text-[#7090AD] hover:text-white cursor-pointer p-1.5 rounded-md transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {requireTextInput && (
          <div className="space-y-1.5">
            <label
              htmlFor="confirm-dialog-input"
              className="block text-xs font-medium text-[#C8DCEF]"
            >
              {requireTextInput.label}
            </label>
            <input
              id="confirm-dialog-input"
              type="text"
              value={textValue}
              onChange={(e) => setTextValue(e.target.value)}
              placeholder={requireTextInput.placeholder}
              className="w-full px-3 py-2 text-xs rounded-lg ss-input"
            />
          </div>
        )}

        {error && (
          <div className="p-3 bg-rose-500/12 border border-rose-500/30 rounded-lg text-xs text-rose-200">
            {error}
          </div>
        )}

        <div className="flex items-center justify-end gap-3 pt-3 border-t border-[#36A8B9]/15">
          <button
            type="button"
            onClick={() => {
              setTextValue('');
              onCancel();
            }}
            disabled={busy}
            className="px-4 py-2 text-xs font-medium rounded-lg ss-btn-secondary whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={busy || !inputValid}
            onClick={() => {
              onConfirm(textValue.trim());
            }}
            className={`px-4 py-2 text-xs font-semibold rounded-lg whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 ${
              confirmTone === 'danger'
                ? 'bg-rose-600 hover:bg-rose-500 text-white'
                : 'ss-btn-primary'
            }`}
          >
            {busy ? 'Processing...' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
};
