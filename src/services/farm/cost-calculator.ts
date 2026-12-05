export interface CostRates {
  filamentCostPerKg: number;
  electricityCostPerKwh: number;
  labourCostPerPrint: number;
  failureMarkupPercent: number;
  profitMarginPercent: number;
  powerWatts: number;
  machineHourlyRate: number;
}

export interface CostInput {
  filamentGrams: number;
  printSeconds: number;
  /** Copies of the same print (labour is charged per copy) */
  quantity?: number;
}

export interface CostBreakdown {
  quantity: number;
  filamentGrams: number;
  printHours: number;
  filament: number;
  electricity: number;
  machine: number;
  labour: number;
  /** Material + electricity + machine + labour */
  baseCost: number;
  failureAllowance: number;
  /** baseCost + failureAllowance: what the print really costs */
  totalCost: number;
  profit: number;
  /** Suggested selling price */
  price: number;
  unitCost: number;
  unitPrice: number;
}

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/**
 * Cost of a print job:
 *   filament   = grams / 1000 × price per kg
 *   electricity= hours × watts / 1000 × price per kWh
 *   machine    = hours × hourly rate (depreciation, nozzles, belts, maintenance)
 *   labour     = per print (plate removal, packing)
 *   total      = (sum) × (1 + failure markup)
 *   price      = total × (1 + profit margin)
 */
export function calculateCost(input: CostInput, rates: CostRates): CostBreakdown {
  const quantity = Math.max(1, Math.floor(input.quantity ?? 1));
  const grams = Math.max(0, input.filamentGrams) * quantity;
  const hours = (Math.max(0, input.printSeconds) / 3600) * quantity;

  const filament = (grams / 1000) * rates.filamentCostPerKg;
  const electricity = hours * (rates.powerWatts / 1000) * rates.electricityCostPerKwh;
  const machine = hours * rates.machineHourlyRate;
  const labour = rates.labourCostPerPrint * quantity;
  const baseCost = filament + electricity + machine + labour;
  const failureAllowance = baseCost * (rates.failureMarkupPercent / 100);
  const totalCost = baseCost + failureAllowance;
  const profit = totalCost * (rates.profitMarginPercent / 100);
  const price = totalCost + profit;

  return {
    quantity,
    filamentGrams: round2(grams),
    printHours: round2(hours),
    filament: round2(filament),
    electricity: round2(electricity),
    machine: round2(machine),
    labour: round2(labour),
    baseCost: round2(baseCost),
    failureAllowance: round2(failureAllowance),
    totalCost: round2(totalCost),
    profit: round2(profit),
    price: round2(price),
    unitCost: round2(totalCost / quantity),
    unitPrice: round2(price / quantity),
  };
}
