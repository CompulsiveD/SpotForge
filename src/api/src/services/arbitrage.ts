import type { Config } from "../config";
import type { ActivityStep, ArbitrageResult, ComputeConfig, PlacementScore, RegionOption, TaskType } from "../models";
import { requireAzure } from "./azure";
import { skus, secondsPerItem } from "./catalog";
import { HttpError, ignoreMissing } from "./errors";
import { snapshots } from "./store";

type Usage = { name?: { value?: string }; currentValue?: number; limit?: number };
type Report = (id: string, label: string, status: ActivityStep["status"], detail?: string, parentId?: string) => void;
export function quotaRemaining(rows: Usage[]) {
  const quota: Record<string, number> = {};
  for (const row of rows) if (row.name?.value && Number.isFinite(row.currentValue) && Number.isFinite(row.limit)) {
    quota[row.name.value.toLowerCase()] = Math.max(0, row.limit! - row.currentValue!);
  }
  return quota;
}

export function quotaEligibility(quota: Record<string, number>, nodes: number, vcpus: number, pool?: { family: string; vcpus: number }) {
  const spot = quota.lowprioritycores;
  const total = quota.cores;
  const family = pool && quota[pool.family.toLowerCase()];
  const reason = spot === undefined || total === undefined || (pool && family === undefined) ? "quota unverified"
    : spot < nodes * vcpus ? "insufficient regional Spot vCPU quota"
    : !pool || Math.min(total, family!) < pool.vcpus ? "insufficient regular system-pool quota" : undefined;
  return { spot: spot ?? 0, regular: family ?? 0, reason };
}

type PriceMeter = { productName?: string; skuName?: string; retailPrice?: number; armSkuName?: string; unitOfMeasure?: string; type?: string; isPrimaryMeterRegion?: boolean };
type Prices = { spot: number | null; payg: number | null };
export function parsePriceMeters(items: PriceMeter[]): Prices {
  const prices: Prices = { spot: null, payg: null };
  for (const meter of items) {
    if (!meter.skuName || /windows/i.test(meter.productName ?? "") || /low priority/i.test(meter.skuName)
      || (meter.type && meter.type !== "Consumption") || (meter.unitOfMeasure && meter.unitOfMeasure !== "1 Hour")
      || !Number.isFinite(meter.retailPrice) || meter.retailPrice! <= 0) continue;
    const type = / Spot$/i.test(meter.skuName.trim()) ? "spot" : "payg";
    prices[type] = Math.min(prices[type] ?? Infinity, meter.retailPrice!);
  }
  return prices;
}

const chunks = <T>(values: T[], size: number) =>
  Array.from({ length: Math.ceil(values.length / size) }, (_, index) => values.slice(index * size, (index + 1) * size));
export function placementBatches(regions: string[], sizes: string[], desiredCount: number, availabilityZones: boolean) {
  return chunks(regions, 8).flatMap(desiredLocations => chunks(sizes, 5).map(batch => ({
    desiredLocations, desiredSizes: batch.map(sku => ({ sku })), desiredCount, availabilityZones,
  })));
}

export function estimate(taskType: TaskType, architecture: ComputeConfig["architecture"], count: number, vcpus: number, nodes: number, prices: Prices, system: number | null) {
  const estimatedMinutes = 10 + Math.ceil(count / nodes) * secondsPerItem[taskType][architecture] * Math.sqrt(4 / vcpus) / 60;
  const hours = estimatedMinutes / 60;
  const estimatedCost = prices.spot !== null && system !== null ? hours * (nodes * prices.spot + system) : 0;
  const estimatedPaygCost = prices.payg !== null && system !== null ? hours * (nodes * prices.payg + system) : 0;
  return { estimatedMinutes, estimatedCost, estimatedPaygCost, savingsPct: prices.spot !== null && estimatedPaygCost ? 100 * (1 - estimatedCost / estimatedPaygCost) : 0 };
}
const scoreWeights: Record<PlacementScore, number> = { High: 1, Medium: .85, Low: .6, Unknown: .5, DataNotFoundOrStale: .5, RestrictedSkuNotAvailable: .5 };
export function rankOptions(rows: RegionOption[], priority: number): RegionOption[] {
  const eligible = rows.filter(row => row.eligible);
  const normalize = (key: "estimatedCost" | "estimatedMinutes") => {
    const values = eligible.map(row => row[key]);
    const min = Math.min(...values), max = Math.max(...values);
    return (row: RegionOption) => min === max ? 1 : (max - row[key]) / (max - min);
  };
  const cost = normalize("estimatedCost"), speed = normalize("estimatedMinutes");
  const score = (row: RegionOption) => (cost(row) * (1 - priority / 100) + speed(row) * priority / 100) * scoreWeights[row.placementScore];
  return [...rows].sort((a, b) => Number(b.eligible) - Number(a.eligible)
    || (a.eligible ? score(b) - score(a) || a.estimatedCost - b.estimatedCost : 0)
    || a.region.localeCompare(b.region) || a.vmSize.localeCompare(b.vmSize))
    .map((row, index) => ({ ...row, rank: index + 1 }));
}

type ResourceSku = { name: string; family?: string; vcpus?: number;
  locationInfo?: { location?: string; zones?: string[] }[];
  restrictions?: { type?: string; values?: string[]; restrictionInfo?: { locations?: string[]; zones?: string[] } }[] };
export function skuAvailable(rows: ResourceSku[], name: string, region: string, zones: string[] = []) {
  const row = rows.find(row => row.name === name);
  if (!row) return false;
  if (zones.length && !zones.every(zone => row.locationInfo?.some(loc => loc.location?.toLowerCase() === region && loc.zones?.includes(zone)))) return false;
  return !row.restrictions?.some(restriction => {
    if (restriction.type === "Location") return [...restriction.values ?? [], ...restriction.restrictionInfo?.locations ?? []].some(loc => loc.toLowerCase() === region);
    const locations = restriction.restrictionInfo?.locations ?? [];
    return restriction.type === "Zone" && (!locations.length || locations.some(loc => loc.toLowerCase() === region))
      && zones.some(zone => (restriction.restrictionInfo?.zones ?? restriction.values)?.includes(zone));
  });
}
const keyOf = (region: string, sku: string) => `${region}:${sku}`;
const validScore = (value?: string): PlacementScore => value && Object.hasOwn(scoreWeights, value) ? value as PlacementScore : "Unknown";
const scoreOrder: PlacementScore[] = ["RestrictedSkuNotAvailable", "Unknown", "DataNotFoundOrStale", "Low", "Medium", "High"];
export function aggregatePlacement(scores: Record<string, PlacementScore>, zones: string[]): PlacementScore {
  if (!zones.length) return scores.regional ?? "Unknown";
  return zones.map(zone => scores[zone] ?? "Unknown")
    .reduce((weakest, score) => scoreOrder.indexOf(score) < scoreOrder.indexOf(weakest) ? score : weakest, "High");
}

export class Arbitrage {
  private cache = new Map<string, { expires: number; value: unknown }>();
  private pending = new Map<string, Promise<unknown>>();
  private placementQueue: Promise<unknown> = Promise.resolve();
  private placementNotBefore = 0;
  constructor(private config: Config) {}

  private async readCache<T>(kind: string, id: string): Promise<T | undefined> {
    const local = this.cache.get(id);
    if (local && local.expires > Date.now()) return local.value as T;
    try {
      const doc = (await ignoreMissing(snapshots().item(id, kind).read<{ expires: number; value: T }>()))?.resource;
      if (doc && doc.expires > Date.now()) { this.memory(id, doc); return doc.value; }
    } catch { /* Azure/cache access is optional for live arbitrage. */ }
  }
  private memory(id: string, doc: { expires: number; value: unknown }) {
    const now = Date.now();
    if (this.cache.size >= 2_048) {
      for (const [cacheKey, data] of this.cache) if (data.expires <= now) this.cache.delete(cacheKey);
      if (this.cache.size >= 2_048) this.cache.delete(this.cache.keys().next().value!);
    }
    this.cache.set(id, doc);
  }
  private async writeCache<T>(kind: string, id: string, value: T) {
    const expires = Date.now() + this.config.snapshotTtlMinutes * 60_000;
    this.memory(id, { expires, value });
    try { await snapshots().items.upsert({ id, kind, expires, value, ttl: this.config.snapshotTtlMinutes * 60 }); }
    catch { /* In-memory cache still works. */ }
  }
  private async cached<T>(kind: string, key: string, fresh: boolean, loader: () => Promise<T>): Promise<T> {
    const id = `${kind}:${key}`;
    const pendingKey = `${id}:${fresh}`;
    const running = this.pending.get(pendingKey);
    if (running) return running as Promise<T>;
    const run = async () => {
      if (!fresh) {
        const cached = await this.readCache<T>(kind, id);
        if (cached !== undefined) return cached;
      }
      const value = await loader();
      await this.writeCache(kind, id, value);
      return value;
    };
    const promise = run().finally(() => this.pending.delete(pendingKey));
    this.pending.set(pendingKey, promise);
    return promise;
  }

  private async prices(region: string, sku: string, fresh: boolean) {
    return this.cached("price", keyOf(region, sku), fresh, async () => {
      const url = new URL("https://prices.azure.com/api/retail/prices");
      url.searchParams.set("api-version", "2023-01-01-preview");
      url.searchParams.set("$filter", `serviceName eq 'Virtual Machines' and armRegionName eq '${region}' and armSkuName eq '${sku}' and priceType eq 'Consumption'`);
      const meters: PriceMeter[] = [];
      let next: string | undefined = url.href;
      for (let page = 0; next && page < 20; page++) {
        if (new URL(next).origin !== url.origin) throw new Error("Unexpected pricing pagination host");
        const res = await fetch(next, { signal: AbortSignal.timeout(12_000) });
        if (!res.ok) throw new Error(`Retail Prices ${res.status}`);
        const data = await res.json() as { Items: PriceMeter[]; NextPageLink?: string };
        meters.push(...data.Items);
        next = data.NextPageLink || undefined;
      }
      return parsePriceMeters(meters);
    });
  }

  private async placement(regions: string[], sizes: string[], count: number, zones: string[], fresh = false, report?: Report) {
    const scores: Record<string, PlacementScore> = Object.fromEntries(regions.flatMap(region => sizes.map(sku => [keyOf(region, sku), "Unknown"])));
    const stale = new Set<string>();
    let throttled = false;
    const zonal = Boolean(zones.length);
    const cacheId = (region: string, sku: string) => `placement:${this.config.subscription}:${keyOf(region, sku)}:${count}:${zonal}`;
    const missing = new Map<string, string[]>();
    await Promise.all(regions.map(async region => {
      const pending = fresh ? sizes : (await Promise.all(sizes.map(async sku => {
        const cached = await this.readCache<Record<string, PlacementScore>>("placement", cacheId(region, sku));
        if (cached === undefined) return sku;
        scores[keyOf(region, sku)] = aggregatePlacement(cached, zones);
      }))).filter((sku): sku is string => sku !== undefined);
      if (pending.length) {
        const key = pending.join(",");
        missing.set(key, [...missing.get(key) ?? [], region]);
      }
    }));
    const batches = [...missing.entries()].flatMap(([pending, regions]) => placementBatches(regions.sort(), pending.split(","), count, zonal));
    report?.("placement-cache", "Check placement snapshots", "completed",
      `${regions.length * sizes.length - batches.reduce((sum, batch) => sum + batch.desiredLocations.length * batch.desiredSizes.length, 0)} cached region/SKU pairs; ${batches.length} Azure requests needed.`, "placement");
    await Promise.all(batches.map(async (body, index) => {
      const stepId = `placement-${index}`;
      const label = `Placement request ${index + 1} of ${batches.length}`;
      const detail = `${body.desiredLocations.join(", ")}; ${body.desiredSizes.map(value => value.sku).join(", ")}. Requests are serialized to respect Azure limits.`;
      report?.(stepId, label, "running", detail, "placement");
      const key = `placement-request:${this.config.subscription}:${JSON.stringify(body)}`;
      const request = async () => {
        if (Date.now() < this.placementNotBefore) return { throttled: true } as const;
        const token = await requireAzure("credential").getToken("https://management.azure.com/.default");
        if (!token) throw new Error("Missing Azure token");
        const response = await fetch(`https://management.azure.com/subscriptions/${this.config.subscription}/providers/Microsoft.Compute/locations/${body.desiredLocations[0]}/placementScores/spot/generate?api-version=2025-06-05`, {
          method: "POST", headers: { Authorization: `Bearer ${token.token}`, "Content-Type": "application/json" },
          body: JSON.stringify(body), signal: AbortSignal.timeout(12_000),
        });
        if (response.status === 429) {
          const header = response.headers.get("Retry-After");
          const now = Date.now();
          const retryAt = header && /^\d+$/.test(header) ? now + Number(header) * 1000 : Date.parse(header ?? "");
          this.placementNotBefore = Number.isFinite(retryAt) ? Math.max(now + 1000, retryAt) : now + 30_000;
          return { throttled: true } as const;
        }
        if (!response.ok) return { throttled: false } as const;
        const data = await response.json() as { placementScores?: { region?: string; sku?: string; score?: string; availabilityZone?: string }[] };
        const pairs: Record<string, Record<string, PlacementScore>> = {};
        for (const entry of data.placementScores ?? []) if (entry.region && entry.sku) {
          const scores = pairs[keyOf(entry.region.toLowerCase(), entry.sku)] ??= {};
          scores[zonal ? entry.availabilityZone ?? "regional" : "regional"] = validScore(entry.score);
        }
        await Promise.all(body.desiredLocations.flatMap(region => body.desiredSizes.map(({ sku }) =>
          this.writeCache("placement", cacheId(region, sku), pairs[keyOf(region, sku)] ?? {}))));
        return { throttled: false, pairs } as const;
      };
      const running = this.pending.get(key) as ReturnType<typeof request> | undefined;
      const promise = running ?? this.placementQueue.then(request).finally(() => this.pending.delete(key));
      if (!running) {
        this.pending.set(key, promise);
        this.placementQueue = promise.catch(() => undefined);
      }
      const response = await promise.catch(() => undefined);
      if (!response) {
        report?.(stepId, label, "warning", "Azure placement request failed; affected scores remain Unknown.", "placement");
        return;
      }
      if (response.throttled) throttled = true;
      await Promise.all(body.desiredLocations.flatMap(region => body.desiredSizes.map(async ({ sku }) => {
        const pair = keyOf(region, sku);
        const values = response.throttled
          ? await this.readCache<Record<string, PlacementScore>>("placement", cacheId(region, sku))
          : response.pairs?.[pair];
        if (!values) return;
        scores[pair] = aggregatePlacement(values, zones);
        if (response.throttled) stale.add(pair);
      })));
      report?.(stepId, label, response.throttled || !response.pairs ? "warning" : "completed",
        response.throttled ? "Azure rate limited the request; usable cached scores are marked stale."
          : response.pairs ? detail : "Azure did not return placement results; affected scores remain Unknown.", "placement");
    }));
    return { scores, stale, throttled };
  }

  async evaluate(taskType: TaskType, itemCount: number, compute: ComputeConfig, fresh = false, regionOnly?: string, onProgress?: (step: ActivityStep) => void) {
    const report: Report = (id, label, status, detail, parentId) =>
      onProgress?.({ id, label, status, detail, parentId, timestamp: new Date().toISOString() });
    if (!this.config.features.arbitrage) throw new HttpError(503, "Arbitrage is not configured");
    const client = requireAzure("compute");
    const warnings = new Set<string>();
    const workerSkus = skus.filter(s => s.arch === compute.architecture && (!compute.vmSkus?.length || compute.vmSkus.includes(s.name)));
    const nodes = compute.nodeCount ?? 2;
    const regions = regionOnly ? [regionOnly] : this.config.regions;
    const zones = compute.zones ?? [];
    const relevant = new Set([...skus.map(sku => sku.name), ...this.config.systemSkus]);
    report("candidates", "Prepare region and compute candidates", "completed", `${regions.length} regions, ${workerSkus.length} worker SKUs, ${nodes} requested Spot nodes per option.`);
    report("skus", "Check SKU availability and restrictions", "running", "Reading valid snapshots or querying Azure by region.");
    report("placement", "Read Spot placement scores", "running", "Checking snapshots first, then requesting missing scores from Azure.");
    report("quota", "Verify regional compute quota", "running", "Checking remaining Spot, total regional and system-pool family vCPUs.");
    const [regionalSkus, placement, regionalQuotas] = await Promise.all([
      Promise.all(regions.map(async region => {
        report(`skus-${region}`, region, "running", "Reading SKU restrictions (a valid cached snapshot may be used).", "skus");
        const values = await this.cached("skus", `${this.config.subscription}:${region}:${this.config.systemSkus.join(",")}`, fresh, async () => {
        const values: ResourceSku[] = [];
        for await (const sku of client.resourceSkus.list({ filter: `location eq '${region}'` })) {
          if (sku.resourceType !== "virtualMachines" || !sku.name || !relevant.has(sku.name)) continue;
          const vcpus = Number(sku.capabilities?.find(c => c.name === "vCPUs")?.value);
          values.push({ name: sku.name, family: sku.family, vcpus: Number.isFinite(vcpus) ? vcpus : undefined,
            locationInfo: sku.locationInfo?.map(({ location, zones }) => ({ location, zones })), restrictions: sku.restrictions });
        }
        return values;
        }).catch(() => { warnings.add(`Resource SKU restrictions unverified in ${region}`); return undefined; });
        report(`skus-${region}`, region, values ? "completed" : "warning",
          values ? `${values.length} relevant SKU records read; applying region and zone restrictions.` : "SKU restrictions could not be verified; affected rows will be ineligible.", "skus");
        return values;
      })).then(values => {
        report("skus", "Check SKU availability and restrictions", values.some(value => !value) ? "warning" : "completed", `${values.filter(Boolean).length} of ${regions.length} regional SKU inventories verified.`);
        return values;
      }),
      this.placement(regions, workerSkus.map(s => s.name), nodes, zones, fresh, report).then(value => {
        const unknown = Object.values(value.scores).filter(score => score === "Unknown").length;
        report("placement", "Read Spot placement scores", value.throttled || unknown ? "warning" : "completed",
          `${Object.keys(value.scores).length} region/SKU scores; ${unknown} Unknown; ${value.stale.size} stale cached scores.`);
        return value;
      }),
      Promise.all(regions.map(async region => {
        report(`quota-${region}`, region, "running", "Reading live vCPU usage and limits.", "quota");
        const values: Usage[] = [];
        try { for await (const row of client.usage.list(region)) values.push(row); }
        catch {
          warnings.add(`Quota unavailable in ${region}`);
          report(`quota-${region}`, region, "warning", "Quota unavailable; affected rows will be ineligible.", "quota");
          return {};
        }
        const quota = quotaRemaining(values);
        report(`quota-${region}`, region, quota.lowprioritycores === undefined || quota.cores === undefined ? "warning" : "completed",
          `Spot vCPUs remaining: ${quota.lowprioritycores ?? "unverified"}; regional vCPUs remaining: ${quota.cores ?? "unverified"}.`, "quota");
        return quota;
      })).then(values => {
        report("quota", "Verify regional compute quota", values.some(value => value.lowprioritycores === undefined || value.cores === undefined) ? "warning" : "completed", `Quota checks finished for ${regions.length} regions; missing data never grants eligibility.`);
        return values;
      }),
    ]);
    const pools = new Map<string, { vmSize: string; pricePerHour: number | null }>();
    const options: RegionOption[] = [];
    const getPrice = (region: string, sku: string) => this.prices(region, sku, fresh).catch(() => {
      warnings.add("One or more Retail Prices queries failed"); return { spot: null, payg: null };
    });
    report("pricing", "Read prices and evaluate launch eligibility", "running", "Reading cached or live Retail Prices for Spot workers and the regular system pool; processing up to three regions at a time.");
    // Limit concurrent calls to the public pricing endpoint.
    for (const group of chunks(regions.map((region, i) => ({ region, quota: regionalQuotas[i], available: regionalSkus[i] })), 3)) {
      await Promise.all(group.map(async ({ region, quota, available }) => {
        report(`pricing-${region}`, region, "running", `Checking system-pool pricing and ${workerSkus.length} worker SKUs against quota, restrictions and your price cap.`, "pricing");
        const candidates = this.config.systemSkus.map(vmSize => {
          const details = available?.find(row => row.name === vmSize);
          const family = details?.family ?? skus.find(s => s.name === vmSize)?.family ?? (vmSize === "Standard_D4ads_v5" ? "standardDADSv5Family" : undefined);
          const vcpus = details?.vcpus ?? skus.find(s => s.name === vmSize)?.vcpus ?? (vmSize === "Standard_D4ads_v5" ? 4 : NaN);
          return { vmSize, family, vcpus, available: available && skuAvailable(available, vmSize, region) };
        }).filter(candidate => candidate.available && candidate.family && Number.isFinite(candidate.vcpus));
        const eligible = candidates.find(candidate =>
          Math.min(quota.cores ?? -1, quota[candidate.family!.toLowerCase()] ?? -1) >= candidate.vcpus);
        const pool = eligible ?? candidates[0];
        const systemPrice = pool ? (await getPrice(region, pool.vmSize)).payg : null;
        if (eligible) pools.set(region, { vmSize: eligible.vmSize, pricePerHour: systemPrice });
        const rows = await Promise.all(workerSkus.map(async sku => {
          const prices = await getPrice(region, sku.name);
          const pair = keyOf(region, sku.name);
          const placementScore = placement.scores[pair];
          const limits = quotaEligibility(quota, nodes, sku.vcpus, pool ? { vcpus: pool.vcpus, family: pool.family! } : undefined);
          const cap = compute.maxSpotPricePerHour ?? -1;
          const reason = (limits.reason === "quota unverified" && limits.reason)
            || (!available && "SKU restrictions unverified")
            || (available && !skuAvailable(available, sku.name, region, zones) && "SKU restricted or unavailable")
            || (!pool && "no available regular system-pool SKU")
            || limits.reason
            || (placementScore === "RestrictedSkuNotAvailable" && "SKU restricted for Spot placement")
            || ((prices.spot === null || prices.payg === null || systemPrice === null) && "price unavailable")
            || (prices.spot !== null && prices.payg !== null && prices.spot > (cap === -1 ? prices.payg : cap) && "Spot price exceeds hard cap")
            || undefined;
          return { region, vmSize: sku.name, architecture: sku.arch, vcpusPerNode: sku.vcpus,
            spotPricePerHour: prices.spot, paygPricePerHour: prices.payg, systemPoolPricePerHour: systemPrice, placementScore,
            ...(placement.stale.has(pair) && { stale: true as const }),
            spotQuotaAvailable: limits.spot, regularQuotaAvailable: limits.regular, nodeCount: nodes,
            ...estimate(taskType, sku.arch, itemCount, sku.vcpus, nodes, prices, systemPrice),
            eligible: !reason, ineligibleReason: reason, rank: 0 };
        }));
        options.push(...rows);
        const eligibleCount = rows.filter(row => row.eligible).length;
        const reasons = [...new Set(rows.filter(row => !row.eligible).map(row => row.ineligibleReason))];
        report(`pricing-${region}`, region, eligibleCount === rows.length ? "completed" : "warning",
          `${eligibleCount} of ${rows.length} options eligible.${reasons.length ? ` Exclusions: ${reasons.join("; ")}.` : ""}`, "pricing");
      }));
    }
    if (options.some(row => row.placementScore === "Unknown")) warnings.add("Spot Placement Score API unavailable or missing results; showing Unknown");
    if (placement.throttled) warnings.add(placement.stale.size
      ? "Spot Placement Score API rate limited; cached placement scores are marked stale"
      : "Spot Placement Score API rate limited; no usable cached placement scores");
    if (options.some(row => row.spotPricePerHour === null || row.paygPricePerHour === null || row.systemPoolPricePerHour === null)) warnings.add("Some retail prices are missing; affected options are ineligible");
    report("pricing", "Read prices and evaluate launch eligibility", warnings.size ? "warning" : "completed", `${options.length} options evaluated; ${options.filter(row => row.eligible).length} eligible.`);
    report("ranking", "Rank viable region / SKU options", "running", "Balancing estimated cost, speed and placement score using your priority.");
    const result: ArbitrageResult = { generatedAt: new Date().toISOString(), taskType, architecture: compute.architecture, itemCount, options: rankOptions(options, compute.priority), warnings: [...warnings].sort() };
    const best = result.options.find(row => row.eligible);
    report("ranking", "Rank viable region / SKU options", best ? "completed" : "warning", best ? `Top eligible option: ${best.region} / ${best.vmSize}. ${warnings.size} warning(s).` : "No options are eligible. Expand the checks above or review exclusions in the results table.");
    return { result, pools };
  }
}
