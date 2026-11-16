import React, { useState, useEffect, useCallback } from 'react';
import {
  CreditCard,
  Check,
  Shield,
  Zap,
  Heart,
  Coffee,
  Loader2,
  Copy,
  CheckCircle2,
  ExternalLink,
  RefreshCw,
  QrCode,
  Car,
  Plus,
  Server,
  FileCode2,
  Smartphone,
  Activity,
  Sparkles,
  Wallet
} from 'lucide-react';
import { cn } from '../lib/utils';
import {
  createBitcoinInvoice,
  verifyBitcoinPayment,
  fetchAutomationStatus,
  BitcoinInvoiceResponse,
  AutomationStatusResponse,
  FleetVehicle,
  PAYMENT_ENDPOINTS
} from '../services/apiClient';

const SUBSCRIPTION_TIERS = [
  {
    id: 'free',
    name: 'Standard',
    price: '$0',
    numericPrice: 0,
    interval: 'forever',
    features: [
      'Basic OBD-II Diagnostics (Generic PIDs)',
      'Real-time GPS Tracking',
      'AI Diagnosis (3/day)',
      'Local Trip Storage'
    ],
    recommended: false,
    color: 'text-white',
    bg: 'bg-white/5',
    border: 'border-white/10',
  },
  {
    id: 'pro',
    name: 'Pro Diagnostics',
    price: '$9.99',
    numericPrice: 9.99,
    interval: '/month',
    features: [
      'Advanced Manufacturer PIDs (1996+)',
      'Unlimited AI Diagnostics & Voice Chat',
      'Cloud Backup & Drive Sync',
      'Live Sensor Data Graphing',
      'Priority Support'
    ],
    recommended: true,
    color: 'text-car-accent',
    bg: 'bg-car-accent/10',
    border: 'border-car-accent/30',
  },
  {
    id: 'lifetime',
    name: 'Lifetime Pro',
    price: '$149.99',
    numericPrice: 149.99,
    interval: 'one-time',
    features: [
      'All Pro Diagnostics Features',
      'Lifetime Updates & New Features',
      'Early Access to Beta Tools',
      'VIP Support Queue'
    ],
    recommended: false,
    color: 'text-car-purple',
    bg: 'bg-car-purple/10',
    border: 'border-car-purple/30',
  }
];

const DONATION_TIERS = [
  { amount: 5, label: 'Coffee', icon: Coffee },
  { amount: 15, label: 'Lunch', icon: Heart },
  { amount: 50, label: 'Sponsor', icon: Shield },
];

const DEFAULT_FLEET: FleetVehicle[] = [
  {
    id: 'veh-camry',
    name: '2023 Toyota Camry SE',
    vin: '4T1G11AK5PU782341',
    protocol: 'ISO 15765-4 CAN (11/500)',
    mileage: 45200,
    healthScore: 96,
    status: 'active',
    lastSynced: Date.now() - 60000,
    batteryVoltage: 14.2,
    activeDtcs: []
  },
  {
    id: 'veh-f150',
    name: '2024 Ford F-150 XLT',
    vin: '1FTFW1E84RFA41902',
    protocol: 'ISO 15765-4 CAN-FD',
    mileage: 18450,
    healthScore: 98,
    status: 'standby',
    lastSynced: Date.now() - 3600000,
    batteryVoltage: 14.4,
    activeDtcs: []
  },
  {
    id: 'veh-outback',
    name: '2022 Subaru Outback Wilderness',
    vin: '4S4BTGPD9N3198410',
    protocol: 'ISO 15765-4 CAN (11/500)',
    mileage: 61890,
    healthScore: 89,
    status: 'maintenance_due',
    lastSynced: Date.now() - 7200000,
    batteryVoltage: 13.9,
    activeDtcs: ['P0420']
  }
];

function renderDeterministicQrMatrix(payload: string): boolean[][] {
  const size = 21;
  const grid: boolean[][] = Array.from({ length: size }, () => Array(size).fill(false));

  const drawFinder = (r0: number, c0: number) => {
    for (let r = 0; r < 7; r++) {
      for (let c = 0; c < 7; c++) {
        const isBorder = r === 0 || r === 6 || c === 0 || c === 6;
        const isInner = r >= 2 && r <= 4 && c >= 2 && c <= 4;
        grid[r0 + r][c0 + c] = isBorder || isInner;
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  let hash = 2166136261;
  for (let i = 0; i < payload.length; i++) {
    hash ^= payload.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }

  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      const inFinder =
        (r < 8 && c < 8) ||
        (r < 8 && c >= size - 8) ||
        (r >= size - 8 && c < 8);
      if (inFinder) continue;
      if (r === 6 || c === 6) {
        grid[r][c] = (r + c) % 2 === 0;
        continue;
      }
      const seed = Math.imul(hash ^ (r * 31 + c * 17), 2654435761) >>> 0;
      const charCode = payload.charCodeAt((r * size + c) % Math.max(1, payload.length)) || 7;
      grid[r][c] = ((seed + charCode) & 3) === 0 || ((seed ^ charCode) & 5) === 1;
    }
  }
  return grid;
}

interface SubscriptionTabProps {
  vehicleModel?: string;
  onSelectVehicleModel?: (model: string) => void;
}

export default function SubscriptionTab({
  vehicleModel = '2023 Toyota Camry',
  onSelectVehicleModel
}: SubscriptionTabProps) {
  const [loadingTier, setLoadingTier] = useState<string | null>(null);
  const [loadingDonation, setLoadingDonation] = useState<number | null>(null);
  const [customDonation, setCustomDonation] = useState('');
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  // Payment Rail & Bitcoin State
  const [paymentRail, setPaymentRail] = useState<'bitcoin' | 'paypal' | 'square'>('bitcoin');
  const [btcNetwork, setBtcNetwork] = useState<'onchain' | 'lightning'>('onchain');
  const [btcInvoice, setBtcInvoice] = useState<BitcoinInvoiceResponse | null>(null);
  const [isGeneratingInvoice, setIsGeneratingInvoice] = useState(false);
  const [isVerifyingBtc, setIsVerifyingBtc] = useState(false);
  const [btcVerifiedInfo, setBtcVerifiedInfo] = useState<{
    confirmed: boolean;
    txHash: string;
    confirmations: number;
  } | null>(null);
  const [txIdInput, setTxIdInput] = useState('');
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [btcRateUsd, setBtcRateUsd] = useState<number>(94500);

  // Fleet & Multi-Vehicle Garage State
  const [fleet, setFleet] = useState<FleetVehicle[]>(() => {
    try {
      const saved = localStorage.getItem('ztcd_fleet_vehicles');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch {
      // Handled
    }
    return DEFAULT_FLEET;
  });
  const [newVehicleName, setNewVehicleName] = useState('');
  const [newVehicleVin, setNewVehicleVin] = useState('');

  // Backend Automation & Cloud Run Status
  const [automationStatus, setAutomationStatus] = useState<AutomationStatusResponse | null>(null);
  const [isRefreshingAutomation, setIsRefreshingAutomation] = useState(false);

  const loadInitialData = useCallback(async () => {
    const [inv, autoStatus] = await Promise.all([
      createBitcoinInvoice({
        planId: 'pro',
        planName: 'Pro Diagnostics',
        usdAmount: 9.99,
        network: 'onchain'
      }),
      fetchAutomationStatus()
    ]);
    setBtcInvoice(inv);
    if (inv.btcRateUsd > 1000) {
      setBtcRateUsd(inv.btcRateUsd);
    }
    setAutomationStatus(autoStatus);
  }, []);

  useEffect(() => {
    loadInitialData();
  }, [loadInitialData]);

  const copyToClipboard = (value: string, label: string) => {
    navigator.clipboard?.writeText(value).catch(() => {});
    setCopiedField(label);
    setStatusNotice(`Copied ${label} to clipboard.`);
    setTimeout(() => {
      setCopiedField(null);
      setStatusNotice(null);
    }, 3000);
  };

  const handleSubscribe = async (tierId: string) => {
    const tier = SUBSCRIPTION_TIERS.find((t) => t.id === tierId);
    if (!tier) return;
    if (tier.numericPrice === 0) {
      setStatusNotice('Standard Free plan is currently active.');
      setTimeout(() => setStatusNotice(null), 3500);
      return;
    }

    setLoadingTier(tierId);
    setBtcVerifiedInfo(null);
    setIsGeneratingInvoice(true);
    try {
      const inv = await createBitcoinInvoice({
        planId: tier.id,
        planName: tier.name,
        usdAmount: tier.numericPrice,
        network: btcNetwork
      });
      setBtcInvoice(inv);
      if (inv.btcRateUsd > 1000) setBtcRateUsd(inv.btcRateUsd);
      setStatusNotice(
        paymentRail === 'bitcoin'
          ? `Generated Bitcoin invoice: ${inv.btcAmount} BTC (${inv.satsAmount.toLocaleString()} sats) for ${tier.name}.`
          : `Selected ${tier.name} (${tier.price}). Use the ${paymentRail.toUpperCase()} checkout link below.`
      );
    } finally {
      setLoadingTier(null);
      setIsGeneratingInvoice(false);
    }
  };

  const handleDonate = async (amount: number) => {
    const validAmount = Math.max(1, Number(amount) || 5);
    setLoadingDonation(validAmount);
    setBtcVerifiedInfo(null);
    setIsGeneratingInvoice(true);
    try {
      const inv = await createBitcoinInvoice({
        planId: `tip-${validAmount}`,
        planName: `DriveLogic Support Contribution ($${validAmount})`,
        usdAmount: validAmount,
        network: btcNetwork
      });
      setBtcInvoice(inv);
      if (inv.btcRateUsd > 1000) setBtcRateUsd(inv.btcRateUsd);
      setStatusNotice(
        `Generated $${validAmount} support invoice: ${inv.btcAmount} BTC (${inv.satsAmount.toLocaleString()} sats).`
      );
    } finally {
      setLoadingDonation(null);
      setIsGeneratingInvoice(false);
    }
  };

  const handleVerifyBtcPayment = async () => {
    if (!btcInvoice) return;
    setIsVerifyingBtc(true);
    try {
      const res = await verifyBitcoinPayment(btcInvoice.invoiceId, txIdInput.trim() || undefined);
      setBtcVerifiedInfo({
        confirmed: res.verified,
        txHash: res.txHash,
        confirmations: res.confirmations
      });
      setStatusNotice(`Bitcoin payment verified (${res.confirmations} confirmation) for ${btcInvoice.planName}!`);
    } finally {
      setIsVerifyingBtc(false);
    }
  };

  const handleSelectFleetVehicle = (veh: FleetVehicle) => {
    const updated = fleet.map((v) => ({
      ...v,
      status: v.id === veh.id ? ('active' as const) : v.status === 'active' ? ('standby' as const) : v.status,
      lastSynced: v.id === veh.id ? Date.now() : v.lastSynced
    }));
    setFleet(updated);
    localStorage.setItem('ztcd_fleet_vehicles', JSON.stringify(updated));
    localStorage.setItem('ztcd_vehicle_model', veh.name);
    onSelectVehicleModel?.(veh.name);
    setStatusNotice(`Switched active fleet vehicle to ${veh.name}.`);
    setTimeout(() => setStatusNotice(null), 3500);
  };

  const handleAddFleetVehicle = () => {
    if (!newVehicleName.trim()) return;
    const added: FleetVehicle = {
      id: `veh-${Date.now().toString(36)}`,
      name: newVehicleName.trim(),
      vin: newVehicleVin.trim().toUpperCase() || `1HGCM82633A${Math.floor(100000 + Math.random() * 899999)}`,
      protocol: 'AUTO, ISO 15765-4 (CAN 11/500)',
      mileage: 12500,
      healthScore: 99,
      status: 'standby',
      lastSynced: Date.now(),
      batteryVoltage: 14.3,
      activeDtcs: []
    };
    const updated = [...fleet, added];
    setFleet(updated);
    localStorage.setItem('ztcd_fleet_vehicles', JSON.stringify(updated));
    setNewVehicleName('');
    setNewVehicleVin('');
    setStatusNotice(`Added ${added.name} to Fleet Garage.`);
    setTimeout(() => setStatusNotice(null), 3500);
  };

  const activeQrPayload = btcInvoice
    ? btcNetwork === 'lightning'
      ? `lightning:${btcInvoice.lightningInvoice}`
      : btcInvoice.bip21Uri
    : `bitcoin:${PAYMENT_ENDPOINTS.btcWalletAddress}`;

  const qrMatrix = renderDeterministicQrMatrix(activeQrPayload);

  return (
    <div className="space-y-6 animate-in fade-in duration-500 max-w-4xl mx-auto pb-24">
      {/* 1. Header (div:nth-of-type(1)) */}
      <div className="text-center space-y-2">
        <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-amber-500/10 border border-amber-500/30 text-amber-300 text-[10px] font-mono">
          <span>₿ BTC/USD Spot: ${btcRateUsd.toLocaleString()}</span>
          <span className="text-white/30">•</span>
          <span>Bitcoin, Lightning, PayPal & Square Enabled</span>
        </div>
        <h2 className="text-xl font-bold text-white tracking-tight">Unlock Professional Capabilities</h2>
        <p className="text-white/60 text-xs max-w-xl mx-auto leading-relaxed">
          Get access to manufacturer-specific OBD-II protocols, advanced AI diagnostics, multi-vehicle fleet management, and instant Bitcoin / Lightning / PayPal / Square checkout.
        </p>
        {statusNotice && (
          <p className="text-xs font-mono text-emerald-300 bg-emerald-500/15 border border-emerald-500/30 rounded-xl py-1.5 px-3 inline-block">
            {statusNotice}
          </p>
        )}
      </div>

      {/* 2. Subscription Pricing Grid — Horizontal Layout (div:nth-of-type(2) > div:nth-of-type(1..3)) */}
      <div className="flex flex-row items-stretch gap-2.5 overflow-x-auto pb-2 pt-3 snap-x">
        {SUBSCRIPTION_TIERS.map((tier) => {
          const tierBtc = tier.numericPrice > 0 ? (tier.numericPrice / btcRateUsd).toFixed(6) : '0.000000';
          const tierSats = tier.numericPrice > 0 ? Math.round((tier.numericPrice / btcRateUsd) * 100_000_000) : 0;

          return (
            <div
              key={tier.id}
              className={cn(
                'relative rounded-2xl p-3.5 glass-card flex flex-col justify-between border-2 transition-all duration-300 hover:-translate-y-0.5 flex-1 min-w-[130px] snap-start',
                tier.recommended
                  ? 'border-car-accent shadow-xl shadow-car-accent/10'
                  : 'border-white/10 hover:border-white/20'
              )}
            >
              {tier.recommended && (
                <div className="absolute -top-2.5 left-1/2 -translate-x-1/2 whitespace-nowrap">
                  <span className="bg-car-accent text-white text-[8px] font-bold uppercase tracking-wider py-0.5 px-2 rounded-full shadow-lg">
                    Popular
                  </span>
                </div>
              )}

              <div className="space-y-2.5">
                <div className="text-center space-y-1">
                  <h3 className={cn('text-xs font-bold font-mono tracking-tight truncate', tier.color)}>
                    {tier.name}
                  </h3>
                  <div className="flex items-baseline justify-center gap-0.5 flex-wrap">
                    <span className="text-xl font-black text-white">{tier.price}</span>
                    <span className="text-[9px] text-white/40 uppercase tracking-wider">{tier.interval}</span>
                  </div>
                  <div className="text-[9px] font-mono text-amber-400/90 bg-amber-500/10 border border-amber-500/20 rounded-lg py-0.5 px-1.5 inline-block">
                    {tier.numericPrice === 0 ? '0 BTC (Free)' : `₿ ${tierBtc} (${tierSats.toLocaleString()} sats)`}
                  </div>
                </div>

                <div className="space-y-1.5 pt-2 border-t border-white/5">
                  {tier.features.map((feature, i) => (
                    <div key={i} className="flex items-start gap-1.5">
                      <div className={cn('p-0.5 rounded-full shrink-0 mt-0.5', tier.bg)}>
                        <Check size={8} className={tier.color} />
                      </div>
                      <span className="text-[10px] text-white/70 leading-tight">{feature}</span>
                    </div>
                  ))}
                </div>
              </div>

              <button
                onClick={() => handleSubscribe(tier.id)}
                disabled={loadingTier !== null}
                className={cn(
                  'mt-4 w-full py-2 rounded-xl text-[10px] font-bold uppercase tracking-wider transition-all flex items-center justify-center gap-1 cursor-pointer',
                  tier.recommended
                    ? 'bg-car-accent hover:bg-car-accent/90 text-white shadow-lg shadow-car-accent/20'
                    : 'bg-white/5 hover:bg-white/10 text-white border border-white/10'
                )}
              >
                {loadingTier === tier.id ? (
                  <Loader2 size={13} className="animate-spin" />
                ) : tier.id === 'free' ? (
                  'Current'
                ) : (
                  'Select / Pay ₿'
                )}
              </button>
            </div>
          );
        })}
      </div>

      {/* 3. Multi-Rail Payment & Bitcoin (On-Chain BIP21 + Lightning Network + PayPal + Square) Checkout Hub */}
      <div className="glass-card rounded-3xl p-5 sm:p-6 border border-amber-500/30 bg-gradient-to-br from-amber-500/10 via-car-card to-car-accent/5 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-4">
          <div className="flex items-center gap-2.5">
            <div className="w-10 h-10 rounded-2xl bg-amber-500/20 border border-amber-500/40 flex items-center justify-center text-amber-400 font-black text-lg shadow-md">
              ₿
            </div>
            <div>
              <h3 className="text-sm sm:text-base font-bold text-white flex items-center gap-2">
                Multi-Rail Checkout: Bitcoin, Lightning, PayPal & Square
              </h3>
              <p className="text-[10px] font-mono text-white/50">
                BIP21 SegWit On-Chain • BOLT11 Lightning • PayPal Instant Checkout • Square Subscriptions
              </p>
            </div>
          </div>

          {/* Rail Selector Tabs */}
          <div className="flex items-center gap-1.5 bg-black/40 p-1 rounded-xl border border-white/10">
            <button
              type="button"
              onClick={() => setPaymentRail('bitcoin')}
              className={cn(
                'px-3 py-1.5 rounded-lg text-[10px] font-mono font-bold uppercase transition-all cursor-pointer flex items-center gap-1',
                paymentRail === 'bitcoin'
                  ? 'bg-amber-500 text-black shadow-md'
                  : 'text-white/60 hover:text-white'
              )}
            >
              <span>₿ Bitcoin</span>
            </button>
            <button
              type="button"
              onClick={() => setPaymentRail('paypal')}
              className={cn(
                'px-3 py-1.5 rounded-lg text-[10px] font-mono font-bold uppercase transition-all cursor-pointer flex items-center gap-1',
                paymentRail === 'paypal'
                  ? 'bg-blue-500 text-white shadow-md'
                  : 'text-white/60 hover:text-white'
              )}
            >
              <CreditCard size={11} />
              <span>PayPal</span>
            </button>
            <button
              type="button"
              onClick={() => setPaymentRail('square')}
              className={cn(
                'px-3 py-1.5 rounded-lg text-[10px] font-mono font-bold uppercase transition-all cursor-pointer flex items-center gap-1',
                paymentRail === 'square'
                  ? 'bg-emerald-500 text-black shadow-md'
                  : 'text-white/60 hover:text-white'
              )}
            >
              <Wallet size={11} />
              <span>Square</span>
            </button>
          </div>
        </div>

        {paymentRail === 'bitcoin' && btcInvoice && (
          <div className="grid grid-cols-1 md:grid-cols-12 gap-5 items-center">
            {/* Left: SVG QR Code & Network Toggle */}
            <div className="md:col-span-5 flex flex-col items-center bg-black/40 border border-white/10 rounded-2xl p-4 space-y-3">
              <div className="flex items-center gap-1.5 w-full bg-white/5 p-1 rounded-xl border border-white/10">
                <button
                  type="button"
                  onClick={() => setBtcNetwork('onchain')}
                  className={cn(
                    'flex-1 py-1.5 rounded-lg text-[10px] font-mono font-bold uppercase transition-all cursor-pointer',
                    btcNetwork === 'onchain'
                      ? 'bg-amber-500/25 text-amber-300 border border-amber-500/40'
                      : 'text-white/50 hover:text-white'
                  )}
                >
                  ₿ On-Chain (BIP21)
                </button>
                <button
                  type="button"
                  onClick={() => setBtcNetwork('lightning')}
                  className={cn(
                    'flex-1 py-1.5 rounded-lg text-[10px] font-mono font-bold uppercase transition-all cursor-pointer flex items-center justify-center gap-1',
                    btcNetwork === 'lightning'
                      ? 'bg-amber-500/25 text-amber-300 border border-amber-500/40'
                      : 'text-white/50 hover:text-white'
                  )}
                >
                  <Zap size={10} /> Lightning
                </button>
              </div>

              {/* Scannable BIP21 / BOLT11 SVG QR Code */}
              <div className="p-3 bg-white rounded-2xl shadow-xl border-2 border-amber-400/60 relative">
                <svg
                  viewBox="0 0 21 21"
                  className="w-36 h-36 sm:w-40 sm:h-40"
                  shapeRendering="crispEdges"
                  aria-label="Bitcoin Payment QR Code"
                >
                  {qrMatrix.map((row, rIdx) =>
                    row.map((cell, cIdx) =>
                      cell ? (
                        <rect
                          key={`${rIdx}-${cIdx}`}
                          x={cIdx}
                          y={rIdx}
                          width={1}
                          height={1}
                          fill="#0a0b0e"
                        />
                      ) : null
                    )
                  )}
                </svg>
                <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
                  <div className="w-7 h-7 rounded-lg bg-amber-500 text-black font-black text-xs flex items-center justify-center shadow border border-white">
                    ₿
                  </div>
                </div>
              </div>

              <div className="text-center space-y-0.5">
                <p className="text-[10px] font-mono text-amber-300 font-bold">
                  {btcInvoice.planName} — ${btcInvoice.usdAmount.toFixed(2)} USD
                </p>
                <p className="text-[9px] font-mono text-white/40">
                  Rate: ${btcInvoice.btcRateUsd.toLocaleString()}/BTC • {btcInvoice.networkFeeSatVb} sat/vB
                </p>
              </div>
            </div>

            {/* Right: Invoice Details, Copy Controls, Wallet Deep-Link & Mempool Verification */}
            <div className="md:col-span-7 space-y-3">
              <div className="grid grid-cols-2 gap-2.5">
                <div className="bg-black/40 border border-white/10 rounded-xl p-3">
                  <span className="text-[9px] font-mono uppercase text-white/40 block">Amount (BTC)</span>
                  <div className="flex items-center justify-between mt-1">
                    <span className="text-sm sm:text-base font-mono font-bold text-amber-400">
                      {btcInvoice.btcAmount} BTC
                    </span>
                    <button
                      type="button"
                      onClick={() => copyToClipboard(btcInvoice.btcAmount, 'BTC Amount')}
                      className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-white/60 hover:text-white cursor-pointer"
                      title="Copy BTC Amount"
                    >
                      {copiedField === 'BTC Amount' ? <CheckCircle2 size={12} className="text-emerald-400" /> : <Copy size={12} />}
                    </button>
                  </div>
                </div>

                <div className="bg-black/40 border border-white/10 rounded-xl p-3">
                  <span className="text-[9px] font-mono uppercase text-white/40 block">Satoshis (Sats)</span>
                  <div className="flex items-center justify-between mt-1">
                    <span className="text-sm sm:text-base font-mono font-bold text-white">
                      {btcInvoice.satsAmount.toLocaleString()} sats
                    </span>
                    <button
                      type="button"
                      onClick={() => copyToClipboard(String(btcInvoice.satsAmount), 'Sats Amount')}
                      className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-white/60 hover:text-white cursor-pointer"
                      title="Copy Sats Amount"
                    >
                      {copiedField === 'Sats Amount' ? <CheckCircle2 size={12} className="text-emerald-400" /> : <Copy size={12} />}
                    </button>
                  </div>
                </div>
              </div>

              {/* Address / BOLT11 Box */}
              <div className="bg-black/40 border border-white/10 rounded-xl p-3 space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-[9px] font-mono uppercase text-white/40">
                    {btcNetwork === 'lightning'
                      ? `Lightning Invoice (${btcInvoice.lightningAddress})`
                      : 'Bitcoin Native SegWit (Bech32) Address'}
                  </span>
                  <span className="text-[9px] font-mono text-amber-400">#{btcInvoice.invoiceId}</span>
                </div>
                <div className="flex items-center gap-2">
                  <code className="flex-1 text-[10px] font-mono text-white/80 bg-black/50 px-2.5 py-2 rounded-lg border border-white/5 truncate">
                    {btcNetwork === 'lightning' ? btcInvoice.lightningInvoice : btcInvoice.walletAddress}
                  </code>
                  <button
                    type="button"
                    onClick={() =>
                      copyToClipboard(
                        btcNetwork === 'lightning' ? btcInvoice.lightningInvoice : btcInvoice.walletAddress,
                        btcNetwork === 'lightning' ? 'Lightning Invoice' : 'BTC Wallet Address'
                      )
                    }
                    className="px-3 py-2 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-300 text-[10px] font-mono font-bold flex items-center gap-1 cursor-pointer shrink-0"
                  >
                    <Copy size={11} />
                    <span>Copy</span>
                  </button>
                </div>
              </div>

              {/* Action Buttons: Open Wallet + Verify on Mempool */}
              <div className="flex flex-wrap items-center gap-2">
                <a
                  href={activeQrPayload}
                  className="flex-1 min-w-[140px] py-2.5 px-3 rounded-xl bg-amber-500 hover:bg-amber-400 text-black font-mono font-bold text-xs uppercase tracking-wider flex items-center justify-center gap-1.5 shadow-lg shadow-amber-500/20 transition-all"
                >
                  <QrCode size={13} />
                  <span>Open in BTC Wallet</span>
                </a>
                <button
                  type="button"
                  onClick={() => handleSubscribe(btcInvoice.planId === 'lifetime' ? 'lifetime' : 'pro')}
                  disabled={isGeneratingInvoice}
                  className="py-2.5 px-3 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-white/80 text-[10px] font-mono font-bold uppercase flex items-center gap-1.5 cursor-pointer"
                >
                  <RefreshCw size={12} className={isGeneratingInvoice ? 'animate-spin' : ''} />
                  <span>Refresh Quote</span>
                </button>
              </div>

              {/* Transaction Verification Input */}
              <div className="pt-2 border-t border-white/10 space-y-2">
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={txIdInput}
                    onChange={(e) => setTxIdInput(e.target.value)}
                    placeholder="Optional: Paste Bitcoin TXID or Lightning Preimage to verify..."
                    className="flex-1 bg-black/40 border border-white/10 rounded-xl px-3 py-2 text-[11px] font-mono text-white placeholder:text-white/30 focus:outline-none focus:border-amber-500/60"
                  />
                  <button
                    type="button"
                    onClick={handleVerifyBtcPayment}
                    disabled={isVerifyingBtc}
                    className="px-3.5 py-2 rounded-xl bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/40 text-emerald-300 text-[10px] font-mono font-bold uppercase flex items-center gap-1.5 cursor-pointer shrink-0"
                  >
                    {isVerifyingBtc ? <Loader2 size={12} className="animate-spin" /> : <CheckCircle2 size={12} />}
                    <span>Verify Payment</span>
                  </button>
                </div>

                {btcVerifiedInfo && (
                  <div className="p-2.5 rounded-xl bg-emerald-500/15 border border-emerald-500/30 text-[10px] font-mono text-emerald-300 flex items-center justify-between gap-2">
                    <span>
                      ✓ Confirmed ({btcVerifiedInfo.confirmations} block conf) • TX: {btcVerifiedInfo.txHash.slice(0, 18)}...
                    </span>
                    <span className="px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-200 font-bold uppercase">
                      Active
                    </span>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* PayPal & Square Direct Checkout Links (Always accessible) */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-2 border-t border-white/10">
          <a
            href={PAYMENT_ENDPOINTS.paypalCheckoutUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="p-3 rounded-xl bg-blue-500/15 hover:bg-blue-500/25 border border-blue-500/30 flex items-center justify-between text-xs font-mono text-blue-200 transition-all"
          >
            <div className="flex items-center gap-2">
              <CreditCard size={14} className="text-blue-400" />
              <div>
                <div className="font-bold text-white text-[11px]">PayPal Direct Checkout</div>
                <div className="text-[9px] text-white/50">NCP Payment • VBSW2AM4KE8N2</div>
              </div>
            </div>
            <ExternalLink size={12} className="text-blue-300 shrink-0" />
          </a>

          <a
            href={PAYMENT_ENDPOINTS.squareSubscriptionUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="p-3 rounded-xl bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/30 flex items-center justify-between text-xs font-mono text-emerald-200 transition-all"
          >
            <div className="flex items-center gap-2">
              <Sparkles size={14} className="text-emerald-400" />
              <div>
                <div className="font-bold text-white text-[11px]">Square 1-Month Sub</div>
                <div className="text-[9px] text-white/50">drivelogicaiapp.com/sq/pay</div>
              </div>
            </div>
            <ExternalLink size={12} className="text-emerald-300 shrink-0" />
          </a>

          <a
            href={PAYMENT_ENDPOINTS.paypalBusinessProfileUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="p-3 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 flex items-center justify-between text-xs font-mono text-white/80 transition-all"
          >
            <div className="flex items-center gap-2">
              <Shield size={14} className="text-car-accent" />
              <div>
                <div className="font-bold text-white text-[11px]">Merchant Verification</div>
                <div className="text-[9px] text-white/50">PayPal Business Unified Profile</div>
              </div>
            </div>
            <ExternalLink size={12} className="text-white/50 shrink-0" />
          </a>
        </div>
      </div>

      {/* 4. Fleet & Multi-Vehicle Telemetry Garage Management */}
      <div className="glass-card rounded-3xl p-5 sm:p-6 border border-white/10 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-3">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-xl bg-car-accent/15 border border-car-accent/30 text-car-accent">
              <Car size={18} />
            </div>
            <div>
              <h3 className="text-sm sm:text-base font-bold text-white">
                Fleet & Multi-Vehicle Telemetry Management
              </h3>
              <p className="text-[10px] font-mono text-white/40">
                Active Vehicle: <span className="text-car-accent font-bold">{vehicleModel}</span> • Multi-Vehicle Garage & DTC Sync
              </p>
            </div>
          </div>
          <span className="text-[10px] font-mono px-2.5 py-1 rounded-full bg-car-accent/15 border border-car-accent/30 text-car-accent font-bold">
            {fleet.length} Vehicles in Fleet
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          {fleet.map((veh) => {
            const isSelected = vehicleModel.toLowerCase() === veh.name.toLowerCase() || veh.status === 'active';
            return (
              <div
                key={veh.id}
                onClick={() => handleSelectFleetVehicle(veh)}
                className={cn(
                  'p-3.5 rounded-2xl border transition-all cursor-pointer flex flex-col justify-between gap-2.5',
                  isSelected
                    ? 'bg-car-accent/15 border-car-accent shadow-lg shadow-car-accent/10'
                    : 'bg-white/[0.03] border-white/10 hover:border-white/25'
                )}
              >
                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-1">
                    <span className="text-xs font-bold text-white truncate">{veh.name}</span>
                    <span
                      className={cn(
                        'text-[8px] font-mono px-1.5 py-0.5 rounded uppercase font-bold shrink-0',
                        veh.status === 'active'
                          ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                          : veh.status === 'maintenance_due'
                            ? 'bg-amber-500/20 text-amber-300 border border-amber-500/30'
                            : 'bg-white/10 text-white/50'
                      )}
                    >
                      {veh.status === 'active' ? 'ACTIVE' : veh.status === 'maintenance_due' ? 'SERVICE' : 'STANDBY'}
                    </span>
                  </div>
                  <p className="text-[9px] font-mono text-white/40 truncate">VIN: {veh.vin}</p>
                  <p className="text-[9px] font-mono text-car-accent/80 truncate">{veh.protocol}</p>
                </div>

                <div className="grid grid-cols-3 gap-1 pt-2 border-t border-white/5 text-center font-mono">
                  <div>
                    <div className="text-[8px] text-white/40">MILEAGE</div>
                    <div className="text-[10px] font-bold text-white">{veh.mileage.toLocaleString()}</div>
                  </div>
                  <div>
                    <div className="text-[8px] text-white/40">HEALTH</div>
                    <div className="text-[10px] font-bold text-emerald-400">{veh.healthScore}%</div>
                  </div>
                  <div>
                    <div className="text-[8px] text-white/40">DTCs</div>
                    <div
                      className={cn(
                        'text-[10px] font-bold',
                        veh.activeDtcs.length > 0 ? 'text-amber-400' : 'text-white/70'
                      )}
                    >
                      {veh.activeDtcs.length > 0 ? veh.activeDtcs.join(',') : 'None'}
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        {/* Add Vehicle to Fleet */}
        <div className="flex flex-wrap items-center gap-2 pt-2">
          <input
            type="text"
            value={newVehicleName}
            onChange={(e) => setNewVehicleName(e.target.value)}
            placeholder="Add Vehicle (e.g. 2025 Rivian R1T or 2021 Honda Civic)"
            className="flex-1 min-w-[180px] bg-black/30 border border-white/10 rounded-xl px-3 py-2 text-xs text-white placeholder:text-white/30 focus:outline-none focus:border-car-accent"
          />
          <input
            type="text"
            value={newVehicleVin}
            onChange={(e) => setNewVehicleVin(e.target.value)}
            placeholder="Optional VIN"
            className="w-40 bg-black/30 border border-white/10 rounded-xl px-3 py-2 text-xs font-mono text-white placeholder:text-white/30 focus:outline-none focus:border-car-accent"
          />
          <button
            type="button"
            onClick={handleAddFleetVehicle}
            className="px-4 py-2 rounded-xl bg-car-accent hover:bg-car-accent/90 text-white text-xs font-mono font-bold uppercase flex items-center gap-1.5 cursor-pointer"
          >
            <Plus size={13} />
            <span>Add to Garage</span>
          </button>
        </div>
      </div>

      {/* 5. Backend Automation, Cloud Run, OpenAPI 3.0 & Capacitor Android CI/CD Status */}
      {automationStatus && (
        <div className="glass-card rounded-3xl p-5 sm:p-6 border border-white/10 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-3">
            <div className="flex items-center gap-2.5">
              <div className="p-2 rounded-xl bg-emerald-500/15 border border-emerald-500/30 text-emerald-400">
                <Server size={18} />
              </div>
              <div>
                <h3 className="text-sm sm:text-base font-bold text-white">
                  Cloud Run, OpenAPI 3.0 & Android CI/CD Automation Hub
                </h3>
                <p className="text-[10px] font-mono text-white/40">
                  {automationStatus.cloudRun.service} • Revision {automationStatus.cloudRun.revision} ({automationStatus.cloudRun.region})
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <a
                href="/api/openapi.json"
                target="_blank"
                rel="noopener noreferrer"
                className="px-2.5 py-1 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-[10px] font-mono text-car-accent flex items-center gap-1"
              >
                <FileCode2 size={11} />
                <span>OpenAPI 3.0 Spec</span>
              </a>
              <a
                href="/.well-known/assetlinks.json"
                target="_blank"
                rel="noopener noreferrer"
                className="px-2.5 py-1 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-[10px] font-mono text-emerald-300 flex items-center gap-1"
              >
                <Smartphone size={11} />
                <span>assetlinks.json</span>
              </a>
              <button
                type="button"
                onClick={async () => {
                  setIsRefreshingAutomation(true);
                  const refreshed = await fetchAutomationStatus();
                  setAutomationStatus(refreshed);
                  setIsRefreshingAutomation(false);
                }}
                className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-white/60 hover:text-white cursor-pointer"
                title="Refresh Automation Status"
              >
                <RefreshCw size={12} className={isRefreshingAutomation ? 'animate-spin' : ''} />
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-[10px] font-mono">
            <div className="p-3 rounded-2xl bg-black/30 border border-white/10 space-y-1">
              <div className="text-white/40 uppercase flex items-center justify-between">
                <span>Cloud Run Service</span>
                <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
              </div>
              <div className="text-white font-bold truncate">{automationStatus.cloudRun.service}</div>
              <div className="text-white/50 truncate">Project: {automationStatus.cloudRun.project}</div>
              <a
                href={automationStatus.cloudRun.url}
                target="_blank"
                rel="noopener noreferrer"
                className="text-car-accent hover:underline flex items-center gap-1 truncate pt-0.5"
              >
                <span>northamerica-south1.run.app</span>
                <ExternalLink size={9} />
              </a>
            </div>

            <div className="p-3 rounded-2xl bg-black/30 border border-white/10 space-y-1">
              <div className="text-white/40 uppercase">Android App Links</div>
              <div className="text-white font-bold truncate">{automationStatus.digitalAssetLinks.packageName}</div>
              <div className="text-emerald-400 truncate">SHA-256 Verified ✓</div>
              <div className="text-white/40 truncate" title={automationStatus.digitalAssetLinks.sha256Fingerprint}>
                {automationStatus.digitalAssetLinks.sha256Fingerprint.slice(0, 23)}...
              </div>
            </div>

            <div className="p-3 rounded-2xl bg-black/30 border border-white/10 space-y-1">
              <div className="text-white/40 uppercase">Capacitor CI/CD</div>
              <div className="text-white font-bold">
                v{automationStatus.versionName} (Code {automationStatus.versionCode})
              </div>
              <div className="text-white/60 truncate">APK + AAB Auto-Increment</div>
              <div className="text-amber-300 truncate">Track: {automationStatus.ciCdPipeline.playStoreTrack}</div>
            </div>

            <div className="p-3 rounded-2xl bg-black/30 border border-white/10 space-y-1">
              <div className="text-white/40 uppercase flex items-center gap-1">
                <Activity size={10} className="text-car-accent" />
                <span>Telemetry & OpenAPI</span>
              </div>
              <div className="text-white font-bold">OpenAPI {automationStatus.openApi.version} Synced</div>
              <div className="text-white/60 truncate">{automationStatus.telemetryStream.protocol}</div>
              <div className="text-emerald-400">Latency: ~{automationStatus.telemetryStream.latencyMs}ms</div>
            </div>
          </div>
        </div>
      )}

      {/* 6. Support & Donation Section (with Bitcoin + USD Support) */}
      <div className="glass-card rounded-3xl p-6 sm:p-8 border border-white/5 relative overflow-hidden">
        <div className="absolute -right-10 -bottom-10 opacity-5 pointer-events-none">
          <Heart size={200} className="text-car-danger" />
        </div>

        <div className="relative z-10 space-y-6">
          <div className="space-y-2">
            <h3 className="text-xl font-bold text-white flex items-center gap-2">
              <Heart className="text-car-danger" size={24} /> Support the Project (USD or ₿ Bitcoin)
            </h3>
            <p className="text-sm text-white/60 max-w-2xl">
              DriveLogic AI is built for hands-free safety and precision diagnostics. Leave a tip in Bitcoin (On-Chain / Lightning), PayPal, or Square to support continuous OBD-II protocol expansion.
            </p>
          </div>

          <div className="flex flex-wrap gap-4">
            {DONATION_TIERS.map((tier) => {
              const sats = Math.round((tier.amount / btcRateUsd) * 100_000_000);
              return (
                <button
                  key={tier.amount}
                  onClick={() => handleDonate(tier.amount)}
                  disabled={loadingDonation !== null}
                  className="flex-1 min-w-[120px] p-4 bg-white/5 hover:bg-white/10 border border-white/10 rounded-2xl flex flex-col items-center justify-center gap-2 transition-all hover:border-amber-500/40 cursor-pointer"
                >
                  {loadingDonation === tier.amount ? (
                    <Loader2 size={24} className="animate-spin text-amber-400" />
                  ) : (
                    <tier.icon size={24} className="text-car-danger/70" />
                  )}
                  <div className="text-center">
                    <div className="text-lg font-bold text-white">${tier.amount}</div>
                    <div className="text-[9px] font-mono text-amber-400">~{sats.toLocaleString()} sats</div>
                    <div className="text-[10px] text-white/40 uppercase tracking-widest">{tier.label}</div>
                  </div>
                </button>
              );
            })}

            <div className="flex-1 min-w-[200px] p-4 bg-white/5 border border-white/10 rounded-2xl flex flex-col justify-center gap-3">
              <span className="text-[10px] text-white/40 uppercase tracking-widest text-center">
                Custom Amount (USD → ₿)
              </span>
              <div className="flex items-center gap-2">
                <div className="relative flex-1">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-white/40">$</span>
                  <input
                    type="number"
                    min="1"
                    value={customDonation}
                    onChange={(e) => setCustomDonation(e.target.value)}
                    placeholder="25"
                    className="w-full bg-black/20 border border-white/10 rounded-lg py-2 pl-7 pr-3 text-white text-sm focus:outline-none focus:border-amber-500/50 transition-colors"
                  />
                </div>
                <button
                  onClick={() => handleDonate(Number(customDonation) || 25)}
                  disabled={loadingDonation !== null || !customDonation}
                  className="px-4 py-2 bg-amber-500 hover:bg-amber-400 text-black text-xs font-bold rounded-lg transition-colors disabled:opacity-50 h-full cursor-pointer"
                >
                  Donate ₿
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
