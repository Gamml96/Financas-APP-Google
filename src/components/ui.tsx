import { type Category, type Transaction } from '../types';
import { cn } from '../utils/cn';
import { AlertTriangle, Apple, Baby, Beer, Bike, Book, Briefcase, Brush, Bus, Camera, Car, Cat, Cloud, CloudRain, Coffee, CookingPot, CreditCard, Crown, Diamond, Dog, DollarSign, Droplets, Dumbbell, Film, Flag, Flame, Flower2, Gamepad2, Gem, Gift, Globe, GraduationCap, Hammer, Heart, HeartHandshake, Home, IceCream, Key, Laptop, Leaf, Lock, MapPin, Mic2, Milk, Moon, MoreHorizontal, Mountain, Music, Music2, Package, Palette, Palmtree, PartyPopper, PawPrint, Pizza, Plane, RefreshCcw, Rocket, Scissors, Shield, Shirt, ShoppingBag, Smartphone, Smile, Sparkles, Stethoscope, Store, Sun, Tag, Ticket, ToyBrick, Train, Truck, Tv, Umbrella, User as UserIcon, Users, Utensils, Wallet, Waves, Wifi, Wine, Wrench, Zap } from 'lucide-react';
import { motion } from 'motion/react';
import React from 'react';

export function SummaryCard({ title, amount, icon, color, trend, alertOnNegative = false, formatValue }: { title: string, amount: number, icon: React.ReactNode, color: 'indigo' | 'emerald' | 'rose', trend?: string, alertOnNegative?: boolean, formatValue?: (v: number) => string }) {
  const colors = {
    indigo: 'bg-indigo-50 dark:bg-indigo-900/30 text-indigo-600 dark:text-indigo-400',
    emerald: 'bg-emerald-50 dark:bg-emerald-900/30 text-emerald-600 dark:text-emerald-400',
    rose: 'bg-rose-50 dark:bg-rose-900/30 text-rose-600 dark:text-rose-400'
  };

  const isNegative = amount < 0;

  const getTrendColor = () => {
    if (!trend || trend === '0%') return 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400';
    const isPositive = trend.startsWith('+');
    const isNegTrend = trend.startsWith('-');
    
    if (color === 'rose') {
      return isNegTrend ? 'bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-400' : 'bg-rose-100 dark:bg-rose-900/40 text-rose-700 dark:text-rose-400';
    }
    return isPositive ? 'bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-400' : 'bg-rose-100 dark:bg-rose-900/40 text-rose-700 dark:text-rose-400';
  };

  return (
    <div className={cn(
      "bg-white dark:bg-slate-900 p-4 sm:p-6 rounded-2xl border transition-all duration-300 shadow-sm hover:shadow-md relative overflow-hidden",
      isNegative && alertOnNegative ? "border-rose-200 dark:border-rose-900/50 bg-rose-50/20 dark:bg-rose-900/10" : "border-slate-200 dark:border-slate-800"
    )}>
      {isNegative && alertOnNegative && (
        <div className="absolute top-0 left-0 w-1 h-full bg-rose-500" />
      )}
      <div className="flex justify-between items-start mb-3 sm:mb-4">
        <div className={cn("p-2 sm:p-3 rounded-xl", colors[color])}>
          {icon}
        </div>
        <div className="flex flex-col items-end gap-1.5 sm:gap-2">
          {trend && (
            <span className={cn(
              "text-[10px] sm:text-xs font-bold px-1.5 sm:px-2 py-0.5 sm:py-1 rounded-full",
              getTrendColor()
            )}>
              {trend}
            </span>
          )}
          {isNegative && alertOnNegative && (
            <motion.div
              initial={{ x: 20, opacity: 0 }}
              animate={{ x: 0, opacity: 1 }}
              className="flex items-center gap-1 text-rose-600 dark:text-rose-400 bg-rose-100 dark:bg-rose-900/30 px-1.5 sm:px-2 py-0.5 sm:py-1 rounded-lg text-[9px] sm:text-[10px] font-bold uppercase tracking-wider border border-rose-200 dark:border-rose-800"
            >
              <AlertTriangle className="w-2.5 h-2.5 sm:w-3 sm:h-3" />
              <span className="hidden xs:inline">Atenção</span>
            </motion.div>
          )}
        </div>
      </div>
      <h4 className="text-slate-500 dark:text-slate-400 text-[10px] sm:text-sm font-medium mb-0.5 sm:mb-1 truncate">{title}</h4>
      <div className="flex items-baseline gap-1 sm:gap-2">
        <p className={cn(
          "text-base sm:text-2xl font-bold tracking-tight truncate",
          isNegative && alertOnNegative ? "text-rose-700 dark:text-rose-400" : "text-slate-900 dark:text-slate-100"
        )}>
          {formatValue ? formatValue(amount) : (Number(amount) || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}
        </p>
      </div>
    </div>
  );
}

// Category Icon Helper
export function CategoryIcon({ iconName, className }: { iconName: string, className?: string }) {
  const icons: Record<string, React.ComponentType<{ className?: string }>> = {
    DollarSign,
    Utensils,
    Home,
    Car,
    Tv,
    Heart,
    ShoppingBag,
    MoreHorizontal,
    RefreshCcw,
    Wallet,
    CreditCard,
    Tag,
    Coffee,
    Bus,
    Plane,
    Music,
    Gamepad2,
    Gift,
    Briefcase,
    GraduationCap,
    Stethoscope,
    Zap,
    Wifi,
    Smartphone,
    Laptop,
    Camera,
    Film,
    Book,
    Dumbbell,
    Palette,
    Scissors,
    Wrench,
    Hammer,
    Truck,
    Package,
    Store,
    Pizza,
    Beer,
    Wine,
    IceCream,
    Apple,
    Leaf,
    Flower2,
    Cloud,
    Umbrella,
    Flame,
    Mountain,
    Waves,
    Smile,
    User: UserIcon,
    Users,
    Shield,
    Lock,
    Key,
    Flag,
    MapPin,
    Globe,
    Rocket,
    Train,
    Bike,
    Sparkles,
    Brush,
    Gem,
    Shirt,
    Crown,
    Diamond,
    Baby,
    Milk,
    ToyBrick,
    CookingPot,
    Cat,
    Dog,
    PawPrint,
    Palmtree,
    Ticket,
    HeartHandshake,
    PartyPopper,
    Mic2,
    Music2,
    Droplets,
    CloudRain,
    Sun,
    Moon
  };
  
  const Icon = icons[iconName] || Tag;
  return <Icon className={className} />;
}

// Transaction Item Component
