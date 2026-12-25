import { Logo } from './layout';
import { Lock, LogOut } from 'lucide-react';
import { motion } from 'motion/react';
import React from 'react';

export function LoginView({ onLogin }: { onLogin: () => void }) {
  const [error, setError] = React.useState<string | null>(null);

  const handleLogin = async () => {
    setError(null);
    try {
      await onLogin();
    } catch (e) {
      setError((e instanceof Error ? e.message : undefined) || 'Erro ao logar com o Google');
    }
  };

  return (
    <div className="min-h-screen bg-indigo-600 dark:bg-slate-950 flex flex-col items-center justify-center p-4 relative overflow-hidden">
      <div className="absolute top-0 left-0 w-full h-full opacity-10 pointer-events-none">
        <div className="absolute top-10 left-10 w-64 h-64 bg-white rounded-full blur-3xl" />
        <div className="absolute bottom-10 right-10 w-96 h-96 bg-indigo-400 rounded-full blur-3xl" />
      </div>

      <motion.div 
        initial={{ y: 20, opacity: 0 }}
        animate={{ y: 0, opacity: 1 }}
        className="bg-white dark:bg-slate-900 p-10 rounded-[2.5rem] shadow-2xl max-w-md w-full text-center relative z-10 border border-white/10"
      >
        <div className="mb-8">
          <Logo className="w-20 h-20 mx-auto" iconClassName="w-10 h-10" />
        </div>
        <h1 className="text-4xl font-black text-slate-900 dark:text-white mb-2 tracking-tight">Vidi</h1>
        <p className="text-slate-500 dark:text-slate-400 mb-10 text-lg leading-relaxed">Sua jornada para a liberdade financeira começa com um olhar atento. 👁️💰</p>
        
        {error && (
          <div className="mb-4 p-4 bg-red-100 text-red-700 rounded-xl text-sm">
            {error}
          </div>
        )}

        <button 
          onClick={handleLogin}
          className="w-full flex items-center justify-center gap-3 bg-white dark:bg-slate-800 border-2 border-slate-100 dark:border-slate-700 py-3 rounded-xl font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 hover:border-indigo-100 dark:hover:border-indigo-900 transition-all"
        >
          <img src="https://www.google.com/favicon.ico" className="w-5 h-5" alt="Google" referrerPolicy="no-referrer" />
          Continuar com Google
        </button>
        
        <p className="mt-8 text-xs text-slate-400 dark:text-slate-500">
          Ao continuar, você concorda com nossos Termos de Serviço e Política de Privacidade.
        </p>
      </motion.div>
    </div>
  );
}

export function AccessDeniedView({ onLogout, userEmail }: { onLogout: () => void, userEmail: string }) {
  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex items-center justify-center p-4">
      <div className="max-w-md w-full bg-white dark:bg-slate-900 rounded-3xl shadow-2xl p-8 border border-slate-100 dark:border-slate-800 text-center">
        <div className="w-16 h-16 bg-rose-100 dark:bg-rose-900/40 text-rose-600 dark:text-rose-400 rounded-2xl flex items-center justify-center mx-auto mb-6">
          <Lock className="w-8 h-8" />
        </div>
        <h1 className="text-2xl font-bold text-slate-900 dark:text-slate-100 mb-2">Acesso Restrito</h1>
        <p className="text-slate-500 dark:text-slate-400 mb-6">
          Olá, <span className="font-semibold text-slate-700 dark:text-slate-300">{userEmail}</span>. 
          Seu acesso ainda não foi liberado pelo administrador.
        </p>
        
        <div className="p-4 bg-amber-50 dark:bg-amber-900/20 border border-amber-100 dark:border-amber-900/50 rounded-2xl mb-8">
          <p className="text-xs text-amber-700 dark:text-amber-400">
            Entre em contato com o proprietário do app para solicitar sua liberação.
          </p>
        </div>

        <button 
          onClick={onLogout}
          className="w-full flex items-center justify-center gap-2 bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 py-3 rounded-xl font-bold hover:bg-slate-200 dark:hover:bg-slate-700 transition-all active:scale-95"
        >
          <LogOut className="w-4 h-4" />
          Sair da conta
        </button>
      </div>
    </div>
  );
}
