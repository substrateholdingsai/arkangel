import { useEffect, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  BellOff,
  Clock,
  Copy,
  CreditCard,
  FileText,
  Phone,
  RefreshCw,
  ShieldAlert,
  User,
} from 'lucide-react';
import { api, type ClientSummary, type DebtSummary } from './api';

interface FichaDelDeudorProps {
  clientId: string;
  open: boolean;
  onClose: () => void;
}

export function FichaDelDeudor({ clientId, open, onClose }: FichaDelDeudorProps) {
  const [data, setData] = useState<{ client: ClientSummary; debts: DebtSummary[] } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setLoading(true);
    setError(null);
    void (async () => {
      try {
        const res = await api.clientDebts(clientId);
        setData(res);
      } catch (e) {
        setError(e instanceof Error ? e.message : 'No se pudo cargar la ficha del deudor');
      } finally {
        setLoading(false);
      }
    })();
  }, [open, clientId]);

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      const res = await api.clientDebts(clientId);
      setData(res);
      setNotice('Ficha actualizada');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'No se pudo actualizar la ficha');
    }
  };

  if (!open) return null;

  const client = data?.client;
  const debts = data?.debts ?? [];
  const totalPendiente = debts
    .filter((d) => d.status === 'pending' || d.status === 'promised')
    .reduce((s, d) => s + d.amount_cents, 0);
  const totalPagado = debts
    .filter((d) => d.status === 'paid')
    .reduce((s, d) => s + d.amount_cents, 0);
  const esDnd = client?.do_not_disturb === 1;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Ficha del deudor"
      className="fixed inset-0 z-50 flex items-center justify-center"
    >
      <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm" onClick={onClose} />
      <div className="relative w-full max-w-2xl max-h-[90vh] flex flex-col overflow-hidden bg-white rounded-2xl shadow-2xl border border-slate-200">
        <div className="flex items-center justify-between p-6 border-b border-slate-100">
          <h2 className="text-lg font-semibold text-slate-900 flex items-center gap-2">
            <User className="h-5 w-5 text-emerald-600" />
            Ficha del Deudor
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-2 text-slate-400 hover:bg-slate-100 hover:text-slate-900 transition-colors"
            aria-label="Cerrar ficha"
          >
            <span className="sr-only">Cerrar</span>
            <span className="text-slate-300">×</span>
          </button>
        </div>

        <div className="overflow-y-auto p-6 space-y-6 flex-1">
          {error && (
            <div className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-800 flex items-start gap-3">
              <AlertCircle className="h-4 w-4 flex-shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}
          {notice && (
            <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-800 flex items-start gap-3">
              <BellOff className="h-4 w-4 flex-shrink-0 mt-0.5" />
              <span>{notice}</span>
            </div>
          )}

          {loading ? (
            <div className="flex flex-col items-center justify-center py-10 text-slate-500">
              <RefreshCw className="h-6 w-6 animate-spin mb-2" />
              <span>Cargando ficha…</span>
            </div>
          ) : client ? (
            <div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
                <div className="rounded-xl border border-slate-200 bg-slate-50 p-5">
                  <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider mb-3">
                    Identidad
                  </h3>
                  <dl className="space-y-3 text-sm">
                    <div className="flex items-start gap-3">
                      <div className="flex-shrink-0 text-slate-400">Nombre</div>
                      <p className="font-medium text-slate-900">{client.name}</p>
                    </div>
                    <div className="flex items-start gap-3">
                      <div className="flex-shrink-0 text-slate-400">Teléfono</div>
                      <div className="flex items-center gap-2">
                        <p className="font-medium text-slate-900">{client.phone}</p>
                        <button
                          type="button"
                          onClick={() => navigator.clipboard.writeText(client.phone)}
                          className="rounded-md p-1.5 text-slate-400 hover:bg-slate-200 hover:text-slate-900 transition-colors"
                          aria-label="Copiar teléfono"
                        >
                          <Copy className="h-3 w-3" />
                        </button>
                      </div>
                    </div>
                    {client.email && (
                      <div className="flex items-start gap-3">
                        <div className="flex-shrink-0 text-slate-400">Correo</div>
                        <div className="flex items-center gap-2">
                          <p className="font-medium text-slate-900">{client.email}</p>
                          <button
                            type="button"
                            onClick={() => navigator.clipboard.writeText(client.email ?? '')}
                            className="rounded-md p-1.5 text-slate-400 hover:bg-slate-200 hover:text-slate-900 transition-colors"
                            aria-label="Copiar correo"
                          >
                            <Copy className="h-3 w-3" />
                          </button>
                        </div>
                      </div>
                    )}
                    {client.curp && (
                      <div className="flex items-start gap-3">
                        <div className="flex-shrink-0 text-slate-400">CURP</div>
                        <p className="font-mono font-medium text-slate-900">{client.curp}</p>
                      </div>
                    )}
                    {client.rfc && (
                      <div className="flex items-start gap-3">
                        <div className="flex-shrink-0 text-slate-400">RFC</div>
                        <p className="font-mono font-medium text-slate-900">{client.rfc}</p>
                      </div>
                    )}
                  </dl>
                </div>

                <div className="rounded-xl border border-slate-200 bg-slate-50 p-5">
                  <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider mb-3">
                    Estado de Contacto
                  </h3>
                  <div className="space-y-3 text-sm">
                    <div
                      className={`flex items-center gap-3 p-3 rounded-lg border ${esDnd ? 'border-red-200 bg-red-50' : 'border-emerald-200 bg-emerald-50'}`}
                    >
                      <div
                        className={`flex-shrink-0 p-1.5 rounded ${esDnd ? 'bg-red-500' : 'bg-emerald-500'}`}
                      >
                        {esDnd ? (
                          <BellOff className="h-3 w-3 text-white" />
                        ) : (
                          <Phone className="h-3 w-3 text-white" />
                        )}
                      </div>
                      <div>
                        <p
                          className={`font-medium text-sm ${esDnd ? 'text-red-800' : 'text-emerald-800'}`}
                        >
                          {esDnd ? 'No Molestar (DND) ACTIVO' : 'Contacto permitido'}
                        </p>
                        <p className="text-[10px] text-slate-500">
                          {esDnd
                            ? 'Los envíos automáticos están bloqueados (Regla 6.1)'
                            : 'El cliente puede recibir mensajes salientes'}
                        </p>
                      </div>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <div
                        className={`p-2 rounded-lg border text-center text-xs ${client.whatsapp_opt_in === 1 ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-slate-100 border-slate-200 text-slate-500'}`}
                      >
                        <div className="font-medium">WhatsApp</div>
                        <div>{client.whatsapp_opt_in === 1 ? 'Opt-in' : 'Sin consentimiento'}</div>
                      </div>
                      <div
                        className={`p-2 rounded-lg border text-center text-xs ${client.sms_opt_in === 1 ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-slate-100 border-slate-200 text-slate-500'}`}
                      >
                        <div className="font-medium">SMS</div>
                        <div>{client.sms_opt_in === 1 ? 'Opt-in' : 'Sin consentimiento'}</div>
                      </div>
                      <div
                        className={`p-2 rounded-lg border text-center text-xs ${client.email_opt_in === 1 ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-slate-100 border-slate-200 text-slate-500'}`}
                      >
                        <div className="font-medium">Email</div>
                        <div>{client.email_opt_in === 1 ? 'Opt-in' : 'Sin consentimiento'}</div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              <div className="rounded-xl border border-slate-200 bg-white p-5">
                <div className="flex items-center justify-between mb-4">
                  <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider">
                    Deudas y Saldo
                  </h3>
                  <button
                    type="button"
                    onClick={handleSave}
                    className="flex items-center gap-2 rounded-md px-3 py-1.5 text-[11px] font-medium bg-slate-100 text-slate-700 hover:bg-slate-200 transition-colors"
                  >
                    <RefreshCw className="h-3 w-3" /> Actualizar
                  </button>
                </div>
                <div className="grid grid-cols-3 gap-4 mb-4">
                  <div className="p-3 rounded-xl border border-slate-200 bg-slate-50">
                    <p className="text-[10px] font-semibold text-slate-500 uppercase">
                      Total pendiente
                    </p>
                    <p className="text-lg font-bold text-slate-900">
                      ${(totalPendiente / 100).toFixed(2)}
                    </p>
                  </div>
                  <div className="p-3 rounded-xl border border-slate-200 bg-slate-50">
                    <p className="text-[10px] font-semibold text-slate-500 uppercase">
                      Total pagado
                    </p>
                    <p className="text-lg font-bold text-slate-900">
                      ${(totalPagado / 100).toFixed(2)}
                    </p>
                  </div>
                  <div className="p-3 rounded-xl border border-slate-200 bg-slate-50">
                    <p className="text-[10px] font-semibold text-slate-500 uppercase">Cuentas</p>
                    <p className="text-lg font-bold text-slate-900">{debts.length}</p>
                  </div>
                </div>
                <div className="overflow-hidden rounded-lg border border-slate-200">
                  <table className="w-full text-sm text-left">
                    <thead>
                      <tr className="bg-slate-50 text-slate-500 uppercase text-[10px]">
                        <th className="px-4 py-3 font-semibold">Monto</th>
                        <th className="px-4 py-3 font-semibold">Vencimiento</th>
                        <th className="px-4 py-3 font-semibold">Estado</th>
                        <th className="px-4 py-3 font-semibold">Folio</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {debts.length === 0 ? (
                        <tr>
                          <td colSpan={4} className="px-4 py-8 text-center text-slate-400 text-sm">
                            Sin deudas registradas
                          </td>
                        </tr>
                      ) : (
                        debts.map((d) => (
                          <tr key={d.id} className="hover:bg-slate-50 transition-colors">
                            <td className="px-4 py-3 font-medium text-slate-900">
                              {(d.amount_cents / 100).toFixed(2)}
                            </td>
                            <td className="px-4 py-3 font-mono text-slate-600">{d.due_date}</td>
                            <td className="px-4 py-3">
                              <span
                                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium ${d.status === 'paid' ? 'bg-emerald-100 text-emerald-700 border border-emerald-200' : d.status === 'promised' ? 'bg-amber-100 text-amber-700 border border-amber-200' : d.status === 'cancelled' ? 'bg-slate-100 text-slate-600 border border-slate-200' : 'bg-blue-100 text-blue-700 border border-blue-200'}`}
                              >
                                {d.status === 'paid' && <CreditCard className="h-3 w-3" />}
                                {d.status === 'promised' && <Clock className="h-3 w-3" />}
                                {d.status === 'cancelled' && <ShieldAlert className="h-3 w-3" />}
                                {d.status === 'pending' && <FileText className="h-3 w-3" />}
                                {d.status.charAt(0).toUpperCase() + d.status.slice(1)}
                              </span>
                            </td>
                            <td className="px-4 py-3 font-mono text-slate-600">{d.folio ?? '—'}</td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="rounded-xl border border-slate-200 bg-white p-5">
                <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider mb-4">
                  Metadatos
                </h3>
                <dl className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-sm">
                  <div className="flex items-start gap-3">
                    <div className="flex-shrink-0 text-slate-400">ID de cliente</div>
                    <p className="font-mono font-medium text-slate-900">{client.id}</p>
                  </div>
                  <div className="flex items-start gap-3">
                    <div className="flex-shrink-0 text-slate-400">Creado</div>
                    <p className="font-medium text-slate-900">{client.created_at}</p>
                  </div>
                  <div className="flex items-start gap-3">
                    <div className="flex-shrink-0 text-slate-400">Actualizado</div>
                    <p className="font-medium text-slate-900">{client.updated_at}</p>
                  </div>
                  <div className="flex items-start gap-3">
                    <div className="flex-shrink-0 text-slate-400">Fuente</div>
                    <p className="font-medium text-slate-900">CSV</p>
                  </div>
                </dl>
              </div>
            </div>
          ) : null}
        </div>

        <div className="border-t border-slate-100 p-4 bg-slate-50 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-200 transition-colors"
          >
            Cerrar
          </button>
        </div>
      </div>
    </div>
  );
}
