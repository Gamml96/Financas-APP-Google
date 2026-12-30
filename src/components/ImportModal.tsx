import { Timestamp } from '../firebase';
import { calculateDueDate } from '../services/dueDate';
import { type SpreadsheetRow, downloadSpreadsheetTemplate, parseSpreadsheet } from '../services/spreadsheet';
import { estimateSpreadsheetImport } from '../services/spreadsheetImport';
import { assertImportFileSize } from '../services/importFile';
import { assessUserQuotaBudget, estimateTransactionImportQuota, type QuotaUsage } from '../services/quota';
import { type Account, type Category, type ImportedTransaction } from '../types';
import { format } from 'date-fns';
import { Download, RefreshCcw } from 'lucide-react';
import React from 'react';
import { useState } from 'react';

export function ImportModal({ accounts, categories, onImport, onCancel, quotaUsage = { reads: 0, writes: 0 } }: {
  accounts: Account[],
  categories: Category[],
  onImport: (transactions: ImportedTransaction[]) => Promise<void>,
  onCancel: () => void,
  /** Uso estimado de cota hoje neste aparelho (orçamento por usuário). */
  quotaUsage?: QuotaUsage
}) {
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<SpreadsheetRow[]>([]);
  const [isProcessing, setIsProcessing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmedEstimate, setConfirmedEstimate] = useState(false);
  const estimate = estimateSpreadsheetImport(preview.length);
  const quotaAssessment = assessUserQuotaBudget(
    quotaUsage,
    estimateTransactionImportQuota(estimate.maxWrites)
  );
  const needsConfirmation = estimate.requiresConfirmation || quotaAssessment.requiresConfirmation;

  const downloadTemplate = async () => {
    const templateData = [
      {
        data: format(new Date(), 'yyyy-MM-dd'),
        valor: 150.50,
        tipo: 'Despesa',
        categoria: 'Alimentação',
        descricao: 'Exemplo de compra',
        conta: accounts[0]?.name || 'Carteira'
      },
      {
        data: format(new Date(), 'yyyy-MM-dd'),
        valor: 3500.00,
        tipo: 'Receita',
        categoria: 'Salário',
        descricao: 'Salário Mensal',
        conta: accounts[0]?.name || 'Conta Corrente'
      }
    ];

    await downloadSpreadsheetTemplate(templateData, "modelo_importacao_financeira.xlsx");
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const selectedFile = e.target.files?.[0];
    if (selectedFile) {
      setFile(selectedFile);
      setConfirmedEstimate(false);
      processFile(selectedFile);
    }
  };

  const processFile = (file: File) => {
    try { assertImportFileSize(file); } catch (err) { setPreview([]); setError(err instanceof Error ? err.message : String(err)); return; }
    setIsProcessing(true);
    setError(null);
    const reader = new FileReader();

    reader.onload = async (e) => {
      try {
        const data = e.target?.result;
        if (file.name.endsWith('.csv')) {
          const Papa = (await import('papaparse')).default;
          Papa.parse(data as string, {
            header: true,
            skipEmptyLines: true,
            complete: (results) => {
              setPreview(results.data);
              setIsProcessing(false);
            },
            error: (err) => {
              setError("Erro ao processar CSV: " + err.message);
              setIsProcessing(false);
            }
          });
        } else {
          const jsonData = await parseSpreadsheet(data as ArrayBuffer);
          setPreview(jsonData);
          setIsProcessing(false);
        }
      } catch (err) {
        setError("Erro ao ler arquivo: " + (err instanceof Error ? err.message : String(err)));
        setIsProcessing(false);
      }
    };

    if (file.name.endsWith('.csv')) {
      reader.readAsText(file);
    } else {
      reader.readAsArrayBuffer(file);
    }
  };

  const handleConfirmImport = async () => {
    if (preview.length === 0) return;
    if (estimate.exceedsCap) {
      setError(
        `A planilha tem ${estimate.rows} linhas e o limite por importação é ${estimate.maxRows}. ` +
          'Divida o arquivo em partes menores e importe uma de cada vez (linhas repetidas são deduplicadas).'
      );
      return;
    }
    if (needsConfirmation && !confirmedEstimate) {
      setError(
        quotaAssessment.requiresConfirmation
          ? quotaAssessment.message
          : `Importação grande: confirme a estimativa de até ${estimate.maxWrites} escritas antes de continuar.`
      );
      return;
    }
    if (accounts.length === 0) {
      setError("Você precisa criar pelo menos uma conta antes de importar transações.");
      return;
    }
    setIsProcessing(true);
    
    try {
      const getRowValue = (row: SpreadsheetRow, keys: string[]) => {
        const foundKey = Object.keys(row).find(k => keys.includes(k.toLowerCase().trim()));
        return foundKey ? row[foundKey] : undefined;
      };

      const mappedTransactions = preview.map((row, index) => {
        // Flexible mapping for common column names
        const accountName = String(getRowValue(row, ['conta', 'account', 'bank', 'banco']) || '').toLowerCase().trim();
        const account = accounts.find(a => a.name.toLowerCase().trim() === accountName) || accounts[0];
        
        const categoryName = String(getRowValue(row, ['categoria', 'category', 'tag']) || '').toLowerCase().trim();
        const category = categories.find(c => c.name.toLowerCase().trim() === categoryName) || 
                         categories.find(c => c.name.toLowerCase().trim() === 'outros') || 
                         categories[0];
        
        if (!account) {
          throw new Error(`Conta não encontrada para a linha ${index + 1}`);
        }
        if (!category) {
          throw new Error(`Categoria não encontrada para a linha ${index + 1}`);
        }

        let date: Date;
        const rawDate = getRowValue(row, ['data', 'date', 'dia']);
        
        if (rawDate instanceof Date) {
          date = rawDate;
        } else if (typeof rawDate === 'string' && rawDate.trim()) {
          // Try parsing DD/MM/YYYY or YYYY-MM-DD
          const cleanDate = rawDate.trim();
          const parts = cleanDate.split(/[/|-]/);
          if (parts.length === 3) {
            if (parts[0].length === 4) { // YYYY-MM-DD
              date = new Date(parseInt(parts[0]), parseInt(parts[1]) - 1, parseInt(parts[2]));
            } else { // DD/MM/YYYY
              date = new Date(parseInt(parts[2]), parseInt(parts[1]) - 1, parseInt(parts[0]));
            }
          } else {
            date = new Date(cleanDate);
          }
        } else if (typeof rawDate === 'number') {
          // Handle Excel serial dates if they come through as numbers
          date = new Date((rawDate - 25569) * 86400 * 1000);
        } else {
          date = new Date();
        }

        if (isNaN(date.getTime())) {
          throw new Error(`Data inválida na linha ${index + 1}: ${rawDate}`);
        }

        const rawAmount = getRowValue(row, ['valor', 'amount', 'preço', 'price', 'total']) || '0';
        const amount = typeof rawAmount === 'number' ? rawAmount : parseFloat(String(rawAmount).replace(/[R$\s]/g, '').replace(',', '.'));
        
        if (isNaN(amount) || amount === 0) {
          throw new Error(`Valor inválido na linha ${index + 1}: ${rawAmount}`);
        }

        const rawType = String(getRowValue(row, ['tipo', 'type']) || '').toLowerCase().trim();
        let type: 'income' | 'expense';

        if (rawType.includes('receita') || rawType.includes('income') || rawType.includes('entrada')) {
          type = 'income';
        } else if (rawType.includes('despesa') || rawType.includes('expense') || rawType.includes('saída') || rawType.includes('saida') || rawType.includes('gasto')) {
          type = 'expense';
        } else {
          // Se não houver coluna de tipo clara, usa o sinal do valor
          type = amount > 0 ? 'income' : 'expense';
        }

        const paymentType: 'credit' | 'debit' = account.type === 'credit' ? 'credit' : 'debit';
        let dueDateValue = date;
        if (paymentType === 'credit' && account.closingDay && account.dueDay) {
          dueDateValue = calculateDueDate(date, account.closingDay, account.dueDay);
        }

        return {
          accountId: account.id,
          amount: Math.abs(amount),
          type,
          paymentType,
          category: category.name,
          description: String(getRowValue(row, ['descricao', 'descrição', 'description', 'memo', 'obs']) || 'Importado'),
          date: Timestamp.fromDate(date),
          dueDate: Timestamp.fromDate(dueDateValue)
        };
      });

      await onImport(mappedTransactions);
    } catch (err) {
      let displayError = err instanceof Error ? err.message : String(err);
      try {
        // Try to parse if it's a Firestore JSON error
        const parsed = JSON.parse(displayError);
        displayError = parsed.error || displayError;
      } catch (e) {
        // Not JSON, use original message
      }
      setError("Erro ao importar: " + displayError);
    } finally {
      setIsProcessing(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex justify-between items-center">
        <p className="text-sm text-slate-500 dark:text-slate-400">Use nosso modelo para garantir que os dados sejam importados corretamente.</p>
        <button 
          onClick={downloadTemplate}
          className="flex items-center gap-2 text-indigo-600 dark:text-indigo-400 hover:text-indigo-700 dark:hover:text-indigo-300 text-sm font-semibold bg-indigo-50 dark:bg-indigo-900/30 px-3 py-1.5 rounded-lg transition-all"
        >
          <Download className="w-4 h-4" />
          <span>Baixar Modelo</span>
        </button>
      </div>

      <div className="bg-slate-50 dark:bg-slate-800/50 p-8 rounded-2xl border-2 border-dashed border-slate-200 dark:border-slate-700 text-center">
        <input 
          type="file" 
          accept=".csv, .xlsx, .xls" 
          onChange={handleFileChange}
          className="hidden"
          id="file-upload"
        />
        <label htmlFor="file-upload" className="cursor-pointer flex flex-col items-center gap-4">
          <div className="w-16 h-16 bg-white dark:bg-slate-800 rounded-2xl shadow-sm border border-slate-100 dark:border-slate-700 flex items-center justify-center text-indigo-600 dark:text-indigo-400">
            <RefreshCcw className="w-8 h-8" />
          </div>
          <div>
            <p className="font-semibold text-slate-900 dark:text-slate-100">Clique para selecionar ou arraste o arquivo</p>
            <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">Suporta CSV, XLSX e XLS</p>
          </div>
        </label>
        {file && <p className="mt-4 text-sm font-medium text-indigo-600 dark:text-indigo-400">{file.name}</p>}
      </div>

      {error && (
        <div className="p-3 bg-rose-50 dark:bg-rose-900/30 border border-rose-100 dark:border-rose-800 text-rose-600 dark:text-rose-400 text-sm rounded-xl">
          {error}
        </div>
      )}

      {preview.length > 0 && (
        <div className="space-y-4">
          <div className="flex justify-between items-center">
            <h3 className="font-semibold text-slate-900 dark:text-slate-100">Prévia ({preview.length} linhas)</h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">Certifique-se que as colunas são: data, valor, tipo, categoria, descricao, conta</p>
          </div>
          <div className="max-h-60 overflow-y-auto border border-slate-100 dark:border-slate-800 rounded-xl">
            <table className="w-full text-left text-sm">
              <thead className="bg-slate-50 dark:bg-slate-900 sticky top-0">
                <tr>
                  {Object.keys(preview[0]).map(key => (
                    <th key={key} className="px-4 py-2 font-semibold text-slate-600 dark:text-slate-400">{key}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {preview.slice(0, 5).map((row, i) => (
                  <tr key={i} className="border-t border-slate-50 dark:border-slate-800">
                    {Object.values(row).map((val, j) => (
                      <th key={j} className="px-4 py-2 font-normal text-slate-500 dark:text-slate-400">{String(val)}</th>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
            {preview.length > 5 && <p className="p-2 text-center text-xs text-slate-400 dark:text-slate-500">E mais {preview.length - 5} linhas...</p>}
          </div>
          <div className="p-3 bg-slate-50 dark:bg-slate-800/50 border border-slate-100 dark:border-slate-800 rounded-xl text-sm text-slate-600 dark:text-slate-300 space-y-2">
            <p>
              Estimativa: até <strong>{estimate.maxWrites}</strong> lançamento(s) gravado(s)
              em {estimate.batches} lote(s) de até 400. Linhas que já existem são
              deduplicadas e não contam como escrita nova.
              Limite por importação: {estimate.maxRows} linhas.
            </p>
            <p className={quotaAssessment.level === 'ok' ? undefined : 'text-amber-600 dark:text-amber-400 font-medium'}>
              {quotaAssessment.message}
            </p>
            {estimate.exceedsCap && (
              <p className="text-rose-600 dark:text-rose-400 font-medium">
                Arquivo acima do limite: divida em partes de até {estimate.maxRows} linhas.
              </p>
            )}
            {needsConfirmation && !estimate.exceedsCap && (
              <label className="flex items-start gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={confirmedEstimate}
                  onChange={(e) => setConfirmedEstimate(e.target.checked)}
                  className="mt-0.5"
                />
                <span>
                  Confirmo importar até {estimate.maxWrites} lançamentos
                  ({estimate.batches} lotes, ~{quotaAssessment.estimate.writes} escritas e
                  ~{quotaAssessment.estimate.estimatedReads} leituras estimadas) nesta importação.
                </span>
              </label>
            )}
          </div>
        </div>
      )}

      <div className="flex gap-3 pt-4">
        <button
          onClick={onCancel}
          className="flex-1 py-3 border border-slate-200 dark:border-slate-700 rounded-xl font-semibold text-slate-600 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-800 transition-all"
        >
          Cancelar
        </button>
        <button
          onClick={handleConfirmImport}
          disabled={isProcessing || preview.length === 0 || estimate.exceedsCap || (needsConfirmation && !confirmedEstimate)}
          className="flex-1 py-3 bg-indigo-600 text-white rounded-xl font-semibold hover:bg-indigo-700 transition-all shadow-lg shadow-indigo-100 dark:shadow-none disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {isProcessing ? 'Importando...' : 'Confirmar Importação'}
        </button>
      </div>
    </div>
  );
}
