import { useState, useEffect } from 'react';
import { motion } from 'motion/react';
import {
  Upload,
  FileText,
  Loader2,
  AlertTriangle,
  CheckCircle2,
  Sparkles,
  Trash2,
  CreditCard,
  X,
  Info,
  Edit,
  Calendar,
  Lock,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import { cn } from '../utils/cn';
import { extractFaturaFromPdf, computeNetTotal, FaturaResult, FaturaTransaction } from '../services/faturaService';
import { extractPdfPages } from '../services/pdfText';
import { importFileTooLarge, MAX_FATURA_IMPORT_FILE_BYTES, MAX_FATURA_IMPORT_FILE_LABEL } from '../services/importFile';
import { assessUserQuotaBudget, estimateTransactionImportQuota, type QuotaUsage } from '../services/quota';
import { buildFaturaDedupQueryPlan } from '../services/faturaDedup';

export interface ImportSummary {
  imported: number;
  skipped: number;
  futureInstallments: number;
  /** Lançamentos que já existiam (ignorados) — para a tela de resumo */
  skippedTransactions?: FaturaTransaction[];
  /** Parcelas futuras criadas — para a tela de resumo */
  futureInstallmentsList?: Array<{
    description: string;
    amount: number;
    installment: number;
    totalInstallments: number;
    dueDate: string;
  }>;
  /** Dedup no servidor bateu no teto de leituras ou falhou (estado local valeu) */
  dedupTruncated?: boolean;
}

interface FaturaImportModalProps {
  /** Lista de contas do usuário para seleção */
  accounts: Array<{ id: string; name: string; type: string; isFavorite?: boolean }>;
  /** Categorias cadastradas pelo usuário (usadas pela IA e nos selects de edição) */
  categories?: string[];
  /** Mapeamento aprendido: descrição normalizada -> categoria (do Firestore) */
  learnedCategories?: Record<string, string>;
  /** Lançamentos já cadastrados (para reaproveitar a categoria de descrições conhecidas) */
  transactions?: Array<{ description?: string; category?: string }>;
  /** Callback para salvar novos mapeamentos aprendidos */
  onLearnCategory?: (description: string, category: string) => void;
  /** Callback ao confirmar a importação */
  onImport: (
    transactions: FaturaTransaction[],
    accountId: string,
    options?: {
      createFutureInstallments?: boolean;
      invoiceDueDate?: string;
      statementPeriodEnd?: string;
    }
  ) => Promise<ImportSummary>;
  /** Callback ao fechar o modal */
  onClose: () => void;
  /** Uso estimado de cota hoje neste aparelho (orçamento por usuário) */
  quotaUsage?: QuotaUsage;
  /** Se true, mostra botão "Ver JSON" em vez de importar */
}

type Step = 'select' | 'password' | 'processing' | 'account' | 'preview' | 'done' | 'error';

/** Etapas mostradas durante a leitura local (é rápido, mas o PDF pode ter várias páginas). */
const PROCESSING_STEPS = [
  'Abrindo o PDF...',
  'Lendo os lançamentos...',
  'Conferindo os totais da fatura...',
];

export default function FaturaImportModal({ onClose, onImport, accounts, categories = [], learnedCategories = {}, transactions = [], onLearnCategory, quotaUsage = { reads: 0, writes: 0 } }: FaturaImportModalProps) {
  const [step, setStep] = useState<Step>('select');
  const [file, setFile] = useState<File | null>(null);
  const [result, setResult] = useState<FaturaResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isImporting, setIsImporting] = useState(false);
  const [selectedAccountId, setSelectedAccountId] = useState<string>('');
  const [summary, setSummary] = useState<ImportSummary | null>(null);
  const [createFutureInstallments, setCreateFutureInstallments] = useState(true);
  const [confirmedQuota, setConfirmedQuota] = useState(false);
  const [processingStep, setProcessingStep] = useState(0);
  const [invoiceDueDate, setInvoiceDueDate] = useState('');
  /** Senha do PDF, quando o banco protege a fatura */
  const [pdfPassword, setPdfPassword] = useState('');
  const [passwordIncorrect, setPasswordIncorrect] = useState(false);
  const [showSkipped, setShowSkipped] = useState(false);
  const [showFuture, setShowFuture] = useState(false);
  /** Texto bruto extraído do PDF (para reportar fatura não reconhecida) */
  const [extractedRawText, setExtractedRawText] = useState<string>('');

  // Filtra apenas contas de crédito/híbridas
  const creditAccounts = accounts.filter(acc => acc.type === 'credit' || acc.type === 'hybrid');
  // Categorias do usuário (fallback para as padrão quando ainda não carregaram)
  const categoryOptions = categories.length > 0
    ? categories
    : ['Alimentação', 'Transporte', 'Compras', 'Entretenimento', 'Saúde', 'Aluguel', 'Encargos', 'Outros'];
  // Se houver uma conta favorita de crédito, seleciona automaticamente
  const defaultAccount = accounts.find(acc => (acc.type === 'credit' || acc.type === 'hybrid') && acc.isFavorite)?.id || creditAccounts[0]?.id || '';

  useEffect(() => {
    if (defaultAccount && !selectedAccountId) {
      setSelectedAccountId(defaultAccount);
    }
  }, [defaultAccount, selectedAccountId]);

  // Avança as etapas da leitura local (rápida, mas o PDF pode ter várias páginas)
  useEffect(() => {
    if (step !== 'processing') {
      setProcessingStep(0);
      return;
    }
    const interval = setInterval(() => {
      setProcessingStep((current) => Math.min(current + 1, PROCESSING_STEPS.length - 1));
    }, 700);
    return () => clearInterval(interval);
  }, [step]);

  /** Lê o PDF (com ou sem senha) e avança para a escolha da conta. */
  const runExtraction = async (selected: File, password?: string) => {
    setError(null);
    setResult(null);
    setExtractedRawText('');
    setStep('processing');

    // Extrai o texto bruto primeiro (útil para reportar fatura não reconhecida)
    try {
      const pages = await extractPdfPages(selected, password);
      const txt = pages.map((p, i) => `===== PÁGINA ${i + 1} =====\\n${p.join('\\n')}`).join('\\n\\n');
      setExtractedRawText(txt);
    } catch {
      // Se falhar (ex.: senha errada), ignora — o erro real vem abaixo
    }

    try {
      const extracted = await extractFaturaFromPdf(selected, {
        categories: categoryOptions,
        password,
        learnedCategories,
        existingTransactions: transactions,
      });
      setResult(extracted);
      setInvoiceDueDate(extracted.invoiceDueDate || '');
      setPasswordIncorrect(false);

      if (extracted.transactions.length === 0) {
        setError('Nenhum lançamento foi extraído da fatura. Verifique se o PDF está legível (com texto selecionável, não imagem).');
        setStep('error');
        return;
      }

      setStep('account');
    } catch (err) {
      // Fatura protegida: pede a senha em vez de mostrar erro
      if (err instanceof Error && err.name === 'PdfPasswordError') {
        setPasswordIncorrect(Boolean((err as Error & { incorrect?: unknown }).incorrect));
        setStep('password');
        return;
      }
      setError((err instanceof Error ? err.message : undefined) || String(err));
      setStep('error');
    }
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const selected = e.target.files?.[0];
    if (!selected) return;

    // Sanity checks. No iOS, o seletor de arquivos às vezes devolve
    // `type` vazio (iCloud/Drive) mesmo para PDFs válidos; nesse caso
    // confiamos na extensão do arquivo.
    const isPdf =
      selected.type === 'application/pdf' ||
      selected.type === '' ||
      selected.type === 'application/octet-stream' ||
      selected.name.toLowerCase().endsWith('.pdf');
    if (!isPdf) {
      setError('Por favor, selecione um arquivo PDF.');
      setStep('error');
      return;
    }
    if (importFileTooLarge(selected, MAX_FATURA_IMPORT_FILE_BYTES)) {
      setError(`O PDF é grande demais (máx: ${MAX_FATURA_IMPORT_FILE_LABEL}).`);
      setStep('error');
      return;
    }

    setFile(selected);
    setPdfPassword('');
    setPasswordIncorrect(false);
    setShowSkipped(false);
    setShowFuture(false);
    await runExtraction(selected);
  };

  /** Reabre o mesmo PDF usando a senha digitada. */
  const handlePasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!file || !pdfPassword.trim()) return;
    await runExtraction(file, pdfPassword.trim());
  };

  const removeTransaction = (index: number) => {
    if (!result) return;
    const updated = result.transactions.filter((_, i) => i !== index);
    setResult({ ...result, transactions: updated });
  };

  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [editForm, setEditForm] = useState<{
    description: string;
    amount: string;
    category: string;
    type: 'purchase' | 'fee' | 'refund';
    date: string;
    installmentNumber?: number;
    installmentTotal?: number;
  } | null>(null);

  const startEdit = (index: number) => {
    const tx = result?.transactions[index];
    if (!tx) return;
    setEditingIndex(index);
    setEditForm({
      description: tx.description,
      amount: String(tx.amount),
      category: tx.category || 'Outros',
      type: tx.type || 'purchase',
      date: tx.date,
      installmentNumber: tx.installmentNumber,
      installmentTotal: tx.installmentTotal,
    });
  };

  const cancelEdit = () => {
    setEditingIndex(null);
    setEditForm(null);
  };

  const saveEdit = () => {
    if (!result || editingIndex === null || !editForm) return;
    const amount = parseFloat(editForm.amount.replace(',', '.'));
    if (isNaN(amount) || amount <= 0) {
      alert('Valor inválido');
      return;
    }
    const updated = [...result.transactions];
    updated[editingIndex] = {
      ...updated[editingIndex],
      description: editForm.description.trim(),
      amount,
      category: editForm.category,
      type: editForm.type,
      date: editForm.date,
      installmentNumber: editForm.installmentNumber,
      installmentTotal: editForm.installmentTotal,
    };
    setResult({ ...result, transactions: updated });
    // Aprende a correção de categoria para futuras importações
    if (onLearnCategory && editForm.category !== result.transactions[editingIndex]?.category) {
      onLearnCategory(updated[editingIndex].description, editForm.category);
    }
    setEditingIndex(null);
    setEditForm(null);
  };

  const handleConfirmImport = async () => {
    if (!result || result.transactions.length === 0) return;
    if (!selectedAccountId) {
      setError('Por favor, selecione uma conta de crédito para importar.');
      setStep('account');
      return;
    }
    if (quotaAssessment.requiresConfirmation && !confirmedQuota) {
      setError(quotaAssessment.message);
      return;
    }
    setIsImporting(true);
    try {
      const importSummary = await onImport(result.transactions, selectedAccountId, {
        createFutureInstallments,
        invoiceDueDate: invoiceDueDate || result.invoiceDueDate,
        statementPeriodEnd: result.statementPeriodEnd,
      });
      setSummary(importSummary);
      setStep('done');
    } catch (err) {
      setError('Erro ao importar: ' + ((err instanceof Error ? err.message : undefined) || String(err)));
      setStep('error');
    } finally {
      setIsImporting(false);
    }
  };

  // Quantas parcelas futuras serão criadas (N+1 ... M de cada compra parcelada)
  const futureInstallmentCount = (result?.transactions || []).reduce((acc, tx) => {
    const total = Number(tx.installmentTotal || 0);
    const current = Number(tx.installmentNumber || 0);
    if (tx.type === 'refund' || total <= 1 || current <= 0 || current >= total) return acc;
    return acc + (total - current);
  }, 0);

  // Estimativa de cota: lançamentos + parcelas futuras (teto; dedup
  // pode gravar menos) + leituras das consultas alvo de dedup pelo
  // teto do plano (groupIds + janela das avulsas), contra o orçamento
  // diário do usuário. Antes a dedup não entrava na estimativa e uma
  // janela movimentada gastava leituras sem aviso.
  const dedupReadCeiling = result
    ? buildFaturaDedupQueryPlan(result.transactions).dedupReadCeiling
    : 0;
  const quotaAssessment = assessUserQuotaBudget(
    quotaUsage,
    estimateTransactionImportQuota(
      (result?.transactions.length || 0) +
        (createFutureInstallments ? futureInstallmentCount : 0),
      { dedupReads: dedupReadCeiling }
    )
  );

  const formatValue = (amount: number) =>
    new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(amount);

  const formatTotal = (txs: FaturaTransaction[]) => computeNetTotal(txs);

  return (
    <div className="space-y-6">
      {/* Cabeçalho */}
      <div className="flex items-center gap-3">
        <div className="w-10 h-10 bg-indigo-100 dark:bg-indigo-900/30 rounded-xl flex items-center justify-center text-indigo-600 dark:text-indigo-400">
          <FileText className="w-5 h-5" />
        </div>
        <div className="flex-1">
          <h3 className="font-bold text-slate-900 dark:text-slate-100">Importar Fatura (PDF)</h3>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Envie o PDF da fatura: a leitura é feita no seu dispositivo, sem enviar nada para fora.
          </p>
        </div>
      </div>

      {/* STEP: Select */}
      {step === 'select' && (
        <div className="space-y-4">
          <div className="bg-slate-50 dark:bg-slate-800/50 p-6 rounded-2xl border-2 border-dashed border-slate-200 dark:border-slate-700 text-center">
            <input
              type="file"
              accept="application/pdf,.pdf"
              onChange={handleFileChange}
              className="hidden"
              id="fatura-pdf-upload"
            />
            <label htmlFor="fatura-pdf-upload" className="cursor-pointer flex flex-col items-center gap-3">
              <div className="w-14 h-14 bg-white dark:bg-slate-800 rounded-2xl shadow-sm border border-slate-100 dark:border-slate-700 flex items-center justify-center text-indigo-600 dark:text-indigo-400">
                <Upload className="w-7 h-7" />
              </div>
              <div>
                <p className="font-semibold text-slate-900 dark:text-slate-100 text-sm">Clique para selecionar o PDF da fatura</p>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">PDF oficial do banco, até {MAX_FATURA_IMPORT_FILE_LABEL}</p>
              </div>
            </label>
          </div>

          <div className="flex items-start gap-2 text-xs text-slate-500 dark:text-slate-400 bg-indigo-50/50 dark:bg-indigo-900/10 p-3 rounded-xl border border-indigo-100 dark:border-indigo-800/50">
            <Info className="w-4 h-4 mt-0.5 text-indigo-500 flex-shrink-0" />
            <span>
              Seu PDF é lido aqui mesmo, no navegador: nada é enviado para servidores de terceiros. Os lançamentos vão direto para o seu Firestore.
            </span>
          </div>
        </div>
      )}

      {/* STEP: Password (faturas protegidas) */}
      {step === 'password' && (
        <form onSubmit={handlePasswordSubmit} className="space-y-4">
          <div className="bg-amber-50 dark:bg-amber-900/20 p-4 rounded-xl border border-amber-200 dark:border-amber-800/50 flex items-start gap-3">
            <Lock className="w-5 h-5 text-amber-600 dark:text-amber-400 flex-shrink-0 mt-0.5" />
            <div className="text-sm">
              <p className="font-semibold text-slate-900 dark:text-slate-100">
                Esta fatura está protegida por senha
              </p>
              <p className="text-slate-600 dark:text-slate-400 mt-1 text-xs leading-relaxed">
                É o banco que protege o arquivo. Costuma ser o seu <strong>CPF (só números)</strong> ou a
                data de nascimento — o próprio banco informa no e-mail ou na tela de download.
              </p>
            </div>
          </div>

          <div className="space-y-2">
            <label
              htmlFor="fatura-pdf-password"
              className="text-xs font-semibold text-slate-600 dark:text-slate-400"
            >
              Senha do PDF
            </label>
            <input
              id="fatura-pdf-password"
              type="password"
              value={pdfPassword}
              onChange={(e) => setPdfPassword(e.target.value)}
              autoFocus
              autoComplete="off"
              placeholder="Digite a senha do arquivo"
              className={cn(
                'w-full px-3 py-2.5 rounded-xl border text-sm bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100',
                passwordIncorrect
                  ? 'border-rose-400 dark:border-rose-600'
                  : 'border-slate-200 dark:border-slate-700'
              )}
            />
            {passwordIncorrect && (
              <p className="text-xs text-rose-600 dark:text-rose-400">
                Senha incorreta. Confira e tente novamente.
              </p>
            )}
            <p className="text-[11px] text-slate-400 dark:text-slate-500">
              A senha é usada só aqui, no seu navegador, para abrir o arquivo. Ela não é salva nem enviada
              para lugar nenhum.
            </p>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setStep('select');
                setPdfPassword('');
                setPasswordIncorrect(false);
              }}
              className="flex-1 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 text-sm font-medium text-slate-600 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
            >
              Outro arquivo
            </button>
            <button
              type="submit"
              disabled={!pdfPassword.trim()}
              className="flex-1 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 disabled:cursor-not-allowed text-white text-sm font-semibold transition-colors flex items-center justify-center gap-2"
            >
              <Lock className="w-4 h-4" />
              Abrir fatura
            </button>
          </div>

          <p className="text-xs text-slate-500 dark:text-slate-400 text-center">
            Arquivo: <span className="font-medium text-slate-600 dark:text-slate-300">{file?.name}</span>
          </p>
        </form>
      )}

      {/* STEP: Processing */}
      {step === 'processing' && (
        <div className="bg-slate-50 dark:bg-slate-800/50 p-8 rounded-2xl text-center border border-slate-200 dark:border-slate-700">
          <div className="flex flex-col items-center gap-4">
            <motion.div
              initial={{ scale: 0.8, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              transition={{ duration: 0.3 }}
              className="w-16 h-16 rounded-full bg-indigo-100 dark:bg-indigo-900/30 flex items-center justify-center relative"
            >
              <Sparkles className="w-8 h-8 text-indigo-600 dark:text-indigo-400 animate-pulse" />
              <div className="absolute inset-0 rounded-full border-4 border-indigo-200 dark:border-indigo-800 animate-ping opacity-50"></div>
            </motion.div>
            <div className="space-y-2">
              <p className="font-bold text-slate-900 dark:text-slate-100">
                {PROCESSING_STEPS[processingStep]}
              </p>
              <p className="text-sm text-slate-500 dark:text-slate-400">
                Leitura local, direto do PDF — leva só alguns segundos.
              </p>
              <p className="text-xs text-slate-400 dark:text-slate-500">
                A conferência dos totais é feita com os números impressos na própria fatura.
              </p>
            </div>
            <div className="flex items-center gap-1.5">
              {PROCESSING_STEPS.map((_, i) => (
                <span
                  key={i}
                  className={cn(
                    'h-1.5 rounded-full transition-all duration-500',
                    i <= processingStep
                      ? 'w-6 bg-indigo-500'
                      : 'w-3 bg-slate-200 dark:bg-slate-700'
                  )}
                />
              ))}
            </div>
            <div className="flex items-center gap-2 text-xs text-slate-400">
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>{file?.name}</span>
            </div>
          </div>
        </div>
      )}

      {/* STEP: Select Account */}
      {step === 'account' && result && (
        <div className="space-y-4">
          <div className="bg-indigo-50 dark:bg-indigo-900/20 p-4 rounded-xl border border-indigo-100 dark:border-indigo-800/50">
            <h4 className="font-semibold text-slate-900 dark:text-slate-100 text-sm mb-1">Selecione a conta para importar</h4>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Os {result.transactions.length} lançamentos extraídos serão vinculados à conta selecionada.
            </p>
          </div>

          <div className="space-y-2">
            {creditAccounts.length > 0 ? (
              creditAccounts.map((acc) => (
                <button
                  key={acc.id}
                  onClick={() => setSelectedAccountId(acc.id)}
                  className={cn(
                    "w-full flex items-center gap-3 p-4 rounded-xl border-2 transition-all text-left",
                    selectedAccountId === acc.id
                      ? "border-indigo-600 bg-indigo-50 dark:bg-indigo-900/30"
                      : "border-slate-200 dark:border-slate-700 hover:border-indigo-300 dark:hover:border-indigo-700"
                  )}
                >
                  <div className={cn(
                    "w-5 h-5 rounded-full border-2 flex items-center justify-center flex-shrink-0",
                    selectedAccountId === acc.id
                      ? "border-indigo-600 bg-indigo-600"
                      : "border-slate-300 dark:border-slate-600"
                  )}>
                    {selectedAccountId === acc.id && <CheckCircle2 className="w-3 h-3 text-white" />}
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="font-semibold text-sm text-slate-900 dark:text-slate-100">{acc.name}</p>
                    <p className="text-xs text-slate-500 dark:text-slate-400 capitalize">{acc.type === 'credit' ? 'Cartão de Crédito' : 'Híbrido'}</p>
                  </div>
                  {acc.isFavorite && (
                    <span className="text-xs font-medium text-amber-600 dark:text-amber-400 bg-amber-50 dark:bg-amber-900/30 px-2 py-0.5 rounded-full">
                      Favorita
                    </span>
                  )}
                </button>
              ))
            ) : (
              <div className="p-4 bg-amber-50 dark:bg-amber-900/20 border border-amber-100 dark:border-amber-800 rounded-xl text-sm text-amber-700 dark:text-amber-400">
                Nenhuma conta de crédito encontrada. Crie uma conta de cartão de crédito primeiro.
              </div>
            )}
          </div>

          {/* Vencimento da fatura */}
          <div className="bg-slate-50 dark:bg-slate-800/50 p-4 rounded-xl border border-slate-100 dark:border-slate-700">
            <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
              Vencimento desta fatura
            </label>
            <input
              type="date"
              value={invoiceDueDate}
              onChange={(e) => setInvoiceDueDate(e.target.value)}
              className="w-full text-sm px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
            />
            <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
              É o que define em qual fatura os lançamentos entram. Confira com o PDF: parcelas antigas (ex.: 5/6 de uma compra de maio) também caem nesta fatura.
            </p>
          </div>

          {/* Botões de navegação */}
          <div className="flex gap-3 pt-2">
            <button
              onClick={() => setStep('select')}
              className="flex-1 py-3 border border-slate-200 dark:border-slate-700 rounded-xl font-semibold text-slate-600 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-800 transition-all"
            >
              Voltar
            </button>
            <button
              onClick={() => setStep('preview')}
              disabled={!selectedAccountId}
              className="flex-1 py-3 bg-indigo-600 text-white rounded-xl font-semibold hover:bg-indigo-700 transition-all shadow-lg shadow-indigo-100 dark:shadow-none disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
            >
              <CreditCard className="w-4 h-4" />
              Próximo: Revisar Lançamentos
            </button>
          </div>
        </div>
      )}

      {/* STEP: Preview */}
      {step === 'preview' && result && (
        <div className="space-y-4">
          {/* Resumo */}
          <div className="grid grid-cols-3 gap-2">
            <div className="bg-emerald-50 dark:bg-emerald-900/20 p-3 rounded-xl border border-emerald-100 dark:border-emerald-800/50">
              <div className="flex items-center gap-1.5 text-emerald-600 dark:text-emerald-400">
                <CheckCircle2 className="w-3.5 h-3.5" />
                <span className="text-[10px] font-bold uppercase tracking-wide">Banco</span>
              </div>
              <p className="font-bold text-sm text-slate-900 dark:text-slate-100 mt-1 truncate">{result.bankName}</p>
            </div>
            <div className="bg-indigo-50 dark:bg-indigo-900/20 p-3 rounded-xl border border-indigo-100 dark:border-indigo-800/50">
              <div className="flex items-center gap-1.5 text-indigo-600 dark:text-indigo-400">
                <CreditCard className="w-3.5 h-3.5" />
                <span className="text-[10px] font-bold uppercase tracking-wide">Lançamentos</span>
              </div>
              <p className="font-bold text-sm text-slate-900 dark:text-slate-100 mt-1">{result.transactions.length}</p>
            </div>
            <div className="bg-amber-50 dark:bg-amber-900/20 p-3 rounded-xl border border-amber-100 dark:border-amber-800/50">
              <div className="flex items-center gap-1.5 text-amber-600 dark:text-amber-400">
                <FileText className="w-3.5 h-3.5" />
                <span className="text-[10px] font-bold uppercase tracking-wide">Total</span>
              </div>
              <p className="font-bold text-sm text-slate-900 dark:text-slate-100 mt-1 truncate">{formatValue(formatTotal(result.transactions))}</p>
            </div>
          </div>

          {/* Vencimento da fatura importada */}
          <div className="flex items-start gap-2 text-xs bg-slate-50 dark:bg-slate-800/50 p-3 rounded-xl border border-slate-100 dark:border-slate-700">
            <Calendar className="w-4 h-4 mt-0.5 text-indigo-500 flex-shrink-0" />
            <span className="text-slate-600 dark:text-slate-400">
              {invoiceDueDate ? (
                <>
                  Fatura com vencimento em{' '}
                  <strong className="text-slate-900 dark:text-slate-100">
                    {invoiceDueDate.split('-').reverse().join('/')}
                  </strong>{' '}
                  — os lançamentos entram nessa fatura, mesmo os parcelados antigos (ex.: 5/6 de uma compra de maio).
                </>
              ) : (
                <>Vencimento não identificado no PDF — o mês será estimado pelo fechamento do cartão.</>
              )}
            </span>
          </div>

          {/* Warnings */}
          {result.warnings && result.warnings.length > 0 && (
            <div className="space-y-1">
              <div className="p-3 bg-amber-50 dark:bg-amber-900/20 border border-amber-100 dark:border-amber-800/50 text-amber-700 dark:text-amber-400 text-xs rounded-xl space-y-1">
                <div className="flex items-center gap-1.5 font-semibold">
                  <AlertTriangle className="w-3.5 h-3.5" />
                  <span>Observações da leitura ({result.warnings.length}):</span>
                </div>
                {result.warnings.map((w, i) => (
                  <p key={i} className="pl-5">• {w}</p>
                ))}
              </div>
              {extractedRawText && extractedRawText.replace(/===== PÁGINA \\d+ =====/g, '').trim().length > 50 && (
                <button
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(extractedRawText);
                      alert('Texto da fatura copiado para a área de transferência. Cole em um e-mail/mensagem para reportar o problema.');
                    } catch {
                      alert('Não foi possível copiar automaticamente.');
                    }
                  }}
                  className="text-[11px] text-indigo-600 dark:text-indigo-400 hover:underline px-1"
                >
                  Copiar texto da fatura (para reportar problema)
                </button>
              )}
            </div>
          )}

          {/* Parcelas futuras */}
          {futureInstallmentCount > 0 && (
            <label className="flex items-start gap-3 p-3 rounded-xl border border-indigo-100 dark:border-indigo-800/50 bg-indigo-50/60 dark:bg-indigo-900/10 cursor-pointer">
              <input
                type="checkbox"
                checked={createFutureInstallments}
                onChange={(e) => setCreateFutureInstallments(e.target.checked)}
                className="mt-0.5 h-4 w-4 accent-indigo-600 flex-shrink-0"
              />
              <div className="flex-1">
                <p className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                  Criar as {futureInstallmentCount} parcelas futuras automaticamente
                </p>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                  As parcelas seguintes (N+1 até M) das compras parceladas entram nos meses seguintes, no mesmo grupo — assim a próxima fatura não duplica.
                </p>
              </div>
            </label>
          )}

          {/* Orçamento de cota por usuário */}
          <div className="p-3 rounded-xl border border-slate-100 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 text-xs space-y-2">
            <p className={quotaAssessment.level === 'ok' ? 'text-slate-600 dark:text-slate-300' : 'text-amber-600 dark:text-amber-400 font-medium'}>
              {quotaAssessment.message}
            </p>
            {quotaAssessment.requiresConfirmation && (
              <label className="flex items-start gap-2 cursor-pointer text-slate-600 dark:text-slate-300">
                <input
                  type="checkbox"
                  checked={confirmedQuota}
                  onChange={(e) => setConfirmedQuota(e.target.checked)}
                  className="mt-0.5"
                />
                <span>Confirmo importar mesmo assim (estimativa de até {quotaAssessment.estimate.transactionWrites} lançamentos).</span>
              </label>
            )}
          </div>

          {/* Lista de transações */}
          <div className="space-y-2">
            <h4 className="font-semibold text-slate-900 dark:text-slate-100 text-sm">Lançamentos detectados</h4>
            <div className="max-h-72 overflow-y-auto border border-slate-100 dark:border-slate-800 rounded-xl bg-white dark:bg-slate-900">
              {result.transactions.map((tx, i) => {
                const isRefund = tx.type === 'refund';
                const isFee = tx.type === 'fee';
                const isEditing = editingIndex === i;

                return (
                  <div key={i} className={cn(
                    "border-t border-slate-50 dark:border-slate-800 transition-colors",
                    isEditing ? "bg-indigo-50/50 dark:bg-indigo-900/20" : "hover:bg-slate-50 dark:hover:bg-slate-800/50"
                  )}>
                    {!isEditing || !editForm ? (
                      <div className="group flex items-start gap-3 p-3 border-b border-slate-100 dark:border-slate-800 last:border-b-0 hover:bg-slate-50 dark:hover:bg-slate-800/50 transition-colors">
                        <div className="text-xs text-slate-400 dark:text-slate-500 w-20 flex-shrink-0 pt-0.5">{tx.date}</div>
                        <div className="flex-1 min-w-0">
                          <p className="font-medium text-sm text-slate-900 dark:text-slate-100 truncate">
                            {tx.description}
                            {tx.installmentNumber && tx.installmentTotal ? (
                              <span className="ml-1.5 text-xs text-indigo-600 dark:text-indigo-400 font-semibold">
                                ({tx.installmentNumber}/{tx.installmentTotal})
                              </span>
                            ) : null}
                          </p>
                          {tx.category && (
                            <span className={cn(
                              "inline-block mt-1 px-1.5 py-0.5 text-[10px] rounded-md font-medium",
                              isRefund
                                ? "bg-emerald-50 dark:bg-emerald-900/30 text-emerald-600 dark:text-emerald-400"
                                : isFee
                                ? "bg-rose-50 dark:bg-rose-900/30 text-rose-600 dark:text-rose-400"
                                : "bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400"
                            )}>
                              {isRefund ? '↩️ ' : isFee ? '🏦 ' : ''}{tx.category}
                            </span>
                          )}
                          {tx.categoryConfident === false && (
                            <span className="inline-block mt-1 ml-1 px-1.5 py-0.5 text-[10px] rounded-md font-medium bg-amber-50 dark:bg-amber-900/30 text-amber-600 dark:text-amber-400">
                              revisar
                            </span>
                          )}
                        </div>
                        <div className={cn(
                          "font-semibold text-sm flex-shrink-0 pt-0.5",
                          isRefund ? "text-emerald-600 dark:text-emerald-400" : "text-rose-600 dark:text-rose-400"
                        )}>
                          {isRefund ? '- ' : ''}{formatValue(tx.amount)}
                        </div>
                        <button
                          onClick={() => startEdit(i)}
                          className="p-1.5 bg-indigo-100 dark:bg-indigo-900/40 text-indigo-600 dark:text-indigo-400 hover:bg-indigo-200 dark:hover:bg-indigo-900/60 rounded-lg transition-all flex-shrink-0"
                          title="Editar lançamento"
                        >
                          <Edit className="w-3.5 h-3.5" />
                        </button>
                        <button
                          onClick={() => removeTransaction(i)}
                          className="p-1.5 bg-rose-100 dark:bg-rose-900/40 text-rose-600 dark:text-rose-400 hover:bg-rose-200 dark:hover:bg-rose-900/60 rounded-lg transition-all flex-shrink-0"
                          title="Remover lançamento"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ) : (
                      <div className="p-3 space-y-3">
                        <div className="grid grid-cols-2 gap-2">
                          <div>
                            <label className="block text-[10px] font-medium text-slate-500 dark:text-slate-400 mb-1">Data</label>
                            <input
                              type="date"
                              value={editForm.date}
                              onChange={(e) => setEditForm((prev) => (prev ? { ...prev, date: e.target.value } : prev))}
                              className="w-full text-xs px-2 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                            />
                          </div>
                          <div>
                            <label className="block text-[10px] font-medium text-slate-500 dark:text-slate-400 mb-1">Valor</label>
                            <input
                              type="number"
                              step="0.01"
                              value={editForm.amount}
                              onChange={(e) => setEditForm((prev) => (prev ? { ...prev, amount: e.target.value } : prev))}
                              className="w-full text-xs px-2 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                            />
                          </div>
                        </div>
                        <div>
                          <label className="block text-[10px] font-medium text-slate-500 dark:text-slate-400 mb-1">Descrição</label>
                          <input
                            type="text"
                            value={editForm.description}
                            onChange={(e) => setEditForm((prev) => (prev ? { ...prev, description: e.target.value } : prev))}
                            className="w-full text-xs px-2 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                          />
                        </div>
                        <div className="grid grid-cols-3 gap-2">
                          <div>
                            <label className="block text-[10px] font-medium text-slate-500 dark:text-slate-400 mb-1">Categoria</label>
                            <select
                              value={editForm.category}
                              onChange={(e) => setEditForm((prev) => (prev ? { ...prev, category: e.target.value } : prev))}
                              className="w-full text-xs px-2 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                            >
                              {categoryOptions.map((cat) => (
                                <option key={cat} value={cat}>{cat}</option>
                              ))}
                            </select>
                          </div>
                          <div>
                            <label className="block text-[10px] font-medium text-slate-500 dark:text-slate-400 mb-1">Tipo</label>
                            <select
                              value={editForm.type}
                              onChange={(e) => setEditForm((prev) => (prev ? { ...prev, type: e.target.value as 'purchase' | 'fee' | 'refund' } : prev))}
                              className="w-full text-xs px-2 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                            >
                              <option value="purchase">Compra</option>
                              <option value="fee">Encargo</option>
                              <option value="refund">Estorno</option>
                            </select>
                          </div>
                          <div>
                            <label className="block text-[10px] font-medium text-slate-500 dark:text-slate-400 mb-1">Parcela</label>
                            <input
                              type="text"
                              placeholder="(N/M)"
                              value={`${editForm.installmentNumber ?? ''}/${editForm.installmentTotal ?? ''}`}
                              onChange={(e) => {
                                const [n, m] = e.target.value.split('/');
                                setEditForm((prev) =>
                                  prev
                                    ? {
                                        ...prev,
                                        installmentNumber: n ? parseInt(n) : undefined,
                                        installmentTotal: m ? parseInt(m) : undefined,
                                      }
                                    : prev
                                );
                              }}
                              className="w-full text-xs px-2 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                            />
                          </div>
                        </div>
                        <div className="flex gap-2 justify-end">
                          <button
                            onClick={cancelEdit}
                            className="px-3 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg transition-colors"
                          >
                            Cancelar
                          </button>
                          <button
                            onClick={saveEdit}
                            className="px-3 py-1.5 text-xs font-medium text-white bg-indigo-600 hover:bg-indigo-700 rounded-lg transition-colors"
                          >
                            Salvar
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* STEP: Done */}
      {step === 'done' && summary && (
        <div className="space-y-4">
          <div className={cn(
            "p-6 rounded-2xl border text-center",
            summary.imported > 0
              ? "bg-emerald-50 dark:bg-emerald-900/20 border-emerald-100 dark:border-emerald-800/50"
              : "bg-amber-50 dark:bg-amber-900/20 border-amber-100 dark:border-amber-800/50"
          )}>
            <div className={cn(
              "w-12 h-12 mx-auto rounded-full flex items-center justify-center",
              summary.imported > 0
                ? "bg-emerald-100 dark:bg-emerald-900/40 text-emerald-600 dark:text-emerald-400"
                : "bg-amber-100 dark:bg-amber-900/40 text-amber-600 dark:text-amber-400"
            )}>
              {summary.imported > 0 ? <CheckCircle2 className="w-6 h-6" /> : <Info className="w-6 h-6" />}
            </div>
            <p className="mt-3 font-bold text-slate-900 dark:text-slate-100">
              {summary.imported > 0 ? 'Importação concluída' : 'Nada novo para importar'}
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              {summary.imported > 0
                ? `${summary.imported} lançamento(s) adicionado(s) ao extrato.`
                : `Os ${summary.skipped} lançamentos desta fatura já estavam importados.`}
            </p>
          </div>

          <div className="grid grid-cols-3 gap-2">
            <div className="bg-slate-50 dark:bg-slate-800/50 p-3 rounded-xl border border-slate-100 dark:border-slate-700">
              <p className="text-[10px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">Importados</p>
              <p className="font-bold text-sm text-slate-900 dark:text-slate-100 mt-1">{summary.imported}</p>
            </div>
            <div className="bg-slate-50 dark:bg-slate-800/50 p-3 rounded-xl border border-slate-100 dark:border-slate-700">
              <p className="text-[10px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">Já existiam</p>
              <p className="font-bold text-sm text-slate-900 dark:text-slate-100 mt-1">{summary.skipped}</p>
            </div>
            <div className="bg-slate-50 dark:bg-slate-800/50 p-3 rounded-xl border border-slate-100 dark:border-slate-700">
              <p className="text-[10px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">Parcelas futuras</p>
              <p className="font-bold text-sm text-slate-900 dark:text-slate-100 mt-1">{summary.futureInstallments}</p>
            </div>
          </div>

          {summary.futureInstallments > 0 && (
            <p className="text-[11px] text-slate-500 dark:text-slate-400 px-1">
              As parcelas futuras foram lançadas nos meses seguintes. Quando as próximas faturas chegarem, esses lançamentos serão reconhecidos e ignorados automaticamente.
            </p>
          )}

          {summary.dedupTruncated && (
            <p className="text-[11px] text-amber-700 dark:text-amber-400 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800/50 rounded-xl p-3">
              A conferência de duplicados no servidor atingiu o limite de leituras (ou falhou) e seguiu com os lançamentos já carregados no aparelho. Se esta fatura também foi importada em outro aparelho agora há pouco, confira se não entrou duplicada.
            </p>
          )}

          {(summary.skippedTransactions?.length || 0) > 0 && (
            <div className="bg-slate-50 dark:bg-slate-800/50 rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
              <button
                onClick={() => setShowSkipped((v) => !v)}
                className="w-full flex items-center justify-between px-4 py-3 text-left hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
              >
                <span className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                  Lançamentos já existentes (ignorados) — {summary.skippedTransactions!.length}
                </span>
                {showSkipped ? <ChevronUp className="w-4 h-4 text-slate-400" /> : <ChevronDown className="w-4 h-4 text-slate-400" />}
              </button>
              {showSkipped && (
                <ul className="divide-y divide-slate-100 dark:divide-slate-800 max-h-48 overflow-y-auto">
                  {summary.skippedTransactions!.map((tx, i) => (
                    <li key={i} className="px-4 py-2 flex items-center justify-between gap-2 text-xs">
                      <span className="truncate text-slate-600 dark:text-slate-400">
                        {tx.description}
                        {tx.installmentNumber && tx.installmentTotal ? ` (${tx.installmentNumber}/${tx.installmentTotal})` : ''}
                      </span>
                      <span className="font-medium text-slate-900 dark:text-slate-100 flex-shrink-0">
                        R$ {Number(tx.amount).toFixed(2).replace('.', ',')}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {(summary.futureInstallmentsList?.length || 0) > 0 && (
            <div className="bg-slate-50 dark:bg-slate-800/50 rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
              <button
                onClick={() => setShowFuture((v) => !v)}
                className="w-full flex items-center justify-between px-4 py-3 text-left hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
              >
                <span className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                  Parcelas futuras criadas — {summary.futureInstallmentsList!.length}
                </span>
                {showFuture ? <ChevronUp className="w-4 h-4 text-slate-400" /> : <ChevronDown className="w-4 h-4 text-slate-400" />}
              </button>
              {showFuture && (
                <ul className="divide-y divide-slate-100 dark:divide-slate-800 max-h-48 overflow-y-auto">
                  {summary.futureInstallmentsList!.map((f, i) => (
                    <li key={i} className="px-4 py-2 flex items-center justify-between gap-2 text-xs">
                      <span className="truncate text-slate-600 dark:text-slate-400">
                        {f.description} ({f.installment}/{f.totalInstallments})
                      </span>
                      <span className="text-slate-500 dark:text-slate-400 flex-shrink-0">
                        {f.dueDate} · R$ {f.amount.toFixed(2).replace('.', ',')}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      )}

      {/* STEP: Error */}
      {step === 'error' && error && (
        <div className="p-4 bg-rose-50 dark:bg-rose-900/20 border border-rose-100 dark:border-rose-800 text-rose-600 dark:text-rose-400 text-sm rounded-xl space-y-3">
          <div className="flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0" />
            <div className="flex-1">
              <p className="font-semibold">Não foi possível processar a fatura</p>
              <p className="text-xs mt-1 whitespace-pre-wrap break-words">{error}</p>
            </div>
          </div>
          <button
            onClick={() => setStep('select')}
            className="mt-1 w-full py-2 bg-rose-100 dark:bg-rose-900/40 text-rose-700 dark:text-rose-300 rounded-lg text-xs font-semibold hover:bg-rose-200 dark:hover:bg-rose-900/60 transition-colors"
          >
            Tentar novamente
          </button>
          {extractedRawText && !error?.includes('imagem') && extractedRawText.replace(/===== PÁGINA \\d+ =====/g, '').trim().length > 50 && (
            <button
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(extractedRawText);
                  setError('Texto da fatura copiado para a área de transferência. Cole em um e-mail/mensagem para reportar o problema.');
                } catch {
                  setError('Não foi possível copiar automaticamente. Selecione o texto abaixo e copie manualmente:\\n\\n' + extractedRawText.slice(0, 500));
                }
              }}
              className="w-full py-2 bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 rounded-lg text-xs font-semibold hover:bg-slate-200 dark:hover:bg-slate-700 transition-colors"
            >
              Copiar texto da fatura (para reportar)
            </button>
          )}
        </div>
      )}

      {/* Ações */}
      <div className="flex gap-3 pt-2">
        {step === 'done' ? (
          <button
            onClick={onClose}
            className="flex-1 py-3 bg-indigo-600 text-white rounded-xl font-semibold hover:bg-indigo-700 transition-all shadow-lg shadow-indigo-100 dark:shadow-none flex items-center justify-center gap-2"
          >
            <CheckCircle2 className="w-4 h-4" />
            Concluir
          </button>
        ) : (
          <button
            onClick={() => {
              if (step === 'preview') setStep('account');
              else if (step === 'account') setStep('select');
              else onClose();
            }}
            className="flex-1 py-3 border border-slate-200 dark:border-slate-700 rounded-xl font-semibold text-slate-600 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-800 transition-all"
          >
            {step === 'preview' ? 'Voltar' : step === 'account' ? 'Voltar' : 'Fechar'}
          </button>
        )}
        {step === 'preview' && (
          <button
            onClick={handleConfirmImport}
            disabled={isImporting || result?.transactions.length === 0 || (quotaAssessment.requiresConfirmation && !confirmedQuota)}
            className="flex-1 py-3 bg-indigo-600 text-white rounded-xl font-semibold hover:bg-indigo-700 transition-all shadow-lg shadow-indigo-100 dark:shadow-none disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
          >
            {isImporting ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                Importando...
              </>
            ) : (
              'Importar lançamentos'
            )}
          </button>
        )}
      </div>
    </div>
  );
}
