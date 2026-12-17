import { useState, type FormEvent } from 'react';
import { AlertTriangle } from 'lucide-react';
import { Label } from '@/components/ui/label';
import { PasswordInput } from '@/components/ui/password-input';

type ResetConfigurationDialogProps = {
  title: string;
  description: string;
  confirmLabel: string;
  /** The host owns the password: it survives the reset and has no recovery key. */
  credentialManagedExternally?: boolean;
  onClose: () => void;
  onReset: () => void;
};

/**
 * Confirmation dialog for deleting the saved setup.
 *
 * Resetting removes the administrator credential, so a session alone must not
 * authorize it. The caller confirms with the current password or the recovery
 * key, either of which the backend verifies before deleting anything.
 */
export function ResetConfigurationDialog({
  title,
  description,
  confirmLabel,
  credentialManagedExternally = false,
  onClose,
  onReset,
}: ResetConfigurationDialogProps) {
  const [mode, setMode] = useState<'password' | 'recoveryKey'>('password');
  const [secret, setSecret] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!secret || isSubmitting) return;

    setIsSubmitting(true);
    setError(null);
    try {
      const response = await fetch('/api/reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          mode === 'password' ? { currentPassword: secret } : { recoveryKey: secret },
        ),
      });
      const data = (await response.json().catch(() => ({}))) as {
        success?: boolean;
        error?: string;
      };
      if (!response.ok || data.success === false) {
        setError(data.error || 'Could not reset configuration.');
        setIsSubmitting(false);
        return;
      }
      onReset();
    } catch {
      setError('Could not reach the server. Make sure the backend is running.');
      setIsSubmitting(false);
    }
  };

  const toggleMode = () => {
    setMode((current) => (current === 'password' ? 'recoveryKey' : 'password'));
    setSecret('');
    setError(null);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 px-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="reset-config-title"
    >
      <div className="w-full max-w-md rounded-xl border border-border bg-card p-5 shadow-xl">
        <div className="flex items-start gap-3">
          <div className="mt-0.5 rounded-full bg-red-500/10 p-2 text-red-500">
            <AlertTriangle className="h-5 w-5" />
          </div>
          <div className="space-y-2">
            <h2 id="reset-config-title" className="text-base font-semibold">
              {title}
            </h2>
            <p className="text-sm text-muted-foreground">{description}</p>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="mt-4 space-y-3">
          <div className="space-y-2">
            <Label htmlFor="reset-secret">
              {mode === 'password' ? 'Current password' : 'Recovery key'}
            </Label>
            <PasswordInput
              id="reset-secret"
              autoComplete={mode === 'password' ? 'current-password' : 'off'}
              autoFocus
              value={secret}
              onChange={(event) => setSecret(event.target.value)}
            />
          </div>

          {!credentialManagedExternally && (
            <button
              type="button"
              onClick={toggleMode}
              disabled={isSubmitting}
              className="text-xs font-medium text-muted-foreground underline underline-offset-2 hover:text-foreground disabled:opacity-50"
            >
              {mode === 'password' ? 'Use recovery key instead' : 'Use current password instead'}
            </button>
          )}

          {error && (
            <p className="text-sm text-red-500" role="alert">
              {error}
            </p>
          )}

          <div className="flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:justify-end">
            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting}
              className="inline-flex h-9 items-center justify-center rounded-full border border-border px-4 text-sm font-medium transition-colors hover:bg-accent disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSubmitting || !secret}
              className="inline-flex h-9 items-center justify-center gap-2 rounded-full bg-red-500 px-4 text-sm font-medium text-white transition-colors hover:bg-red-600 disabled:opacity-50"
            >
              {isSubmitting && (
                <span className="h-4 w-4 rounded-full border-2 border-white/30 border-t-white animate-spin" />
              )}
              {confirmLabel}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
