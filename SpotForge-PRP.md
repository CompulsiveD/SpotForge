# PRP: **SpotForge** (working title)

## One-sentence idea
A hands-on Azure workshop and deployed web application (modeled after `C:\Users\jaythakkar\Source\CalmVault`) that teaches technical leaders how to run resilient, cost-optimized Hugging Face batch AI workloads wherever Azure compute quota and Spot capacity are available and cheapest—dynamically provisioning and auto-destroying ephemeral regional AKS clusters.

## Problem
ISVs, universities, and healthcare research teams face two constant bottlenecks with AI and batch compute: regional GPU/CPU scarcity (waiting days or weeks for quota increases) and high Pay-As-You-Go infrastructure costs. Most teams deploy workloads into a single hardcoded Azure region and SKU, leaving massive cost savings and idle multi-region/multi-architecture Spot capacity (Intel, AMD, ARM64, GPU) on the table because stitching together quota discovery, Spot placement scores, pricing APIs, and ephemeral cluster orchestration feels too complex.

## Target audience
- **Workshop Learners / End Users:** Cloud administrators, platform engineers, research computing leads, and mid-level technical leadership in **ISVs, Higher Education, and Healthcare / Life Sciences Research**.
- **Tenancy & Access Model:** Single-attendee lab deployment (each learner deploys their own stack in Azure, just like CalmVault), gated by an auto-generated **Lab Passcode (PIN)** or zero-code **Azure Container Apps Entra ID EasyAuth** so public internet traffic cannot trigger AKS deployments.
- **Workshop Constraint:** Zero quota-request delays—the application discovers and filters strictly to regions and VM families where the learner's subscription *already* holds usable quota (especially `lowPriorityCores` Spot quota).

## User journey
1. **Authenticate & Pick Batch Task:** The learner opens the permanently hosted Control Plane web UI, unlocks it via Lab PIN / Entra EasyAuth, and selects a Hugging Face batch task (**Image Generation** as the primary showcase, plus **Batch LLM Text Extraction**, **Audio Transcription**, or **Scientific/Genomic Embeddings**).
2. **Generate Sample Data:** Clicks **Generate Sample Data** to create a themed synthetic batch (10–100+ items, such as medical/research imaging concepts, product design variations, clinical research abstracts, audio clips, or genomic/document snippets) and enqueue them into **Azure Storage Queues**.
3. **Configure Compute Strategy (Basic vs. Advanced):**
   - **Basic Mode:** Pick target architecture family (**Intel x86, AMD x86, ARM64, or NVIDIA GPU**) and set a priority slider (**Lowest Cost** vs. **Fastest Completion**).
   - **Advanced Mode:** Choose specific VM SKUs, max Spot hourly price (`$/hr`), node count / worker parallelism, Availability Zones, toggle **AKS Node Autoprovisioning (Karpenter / NAP)** for automatic multi-SKU fallback on Spot eviction, and select **Run Immediately** vs. **Scheduled "Wait-for-Cheapest-Spot-Window"** (hold job until target Spot price/score threshold is met or a deadline arrives).
4. **Live Region, Quota & Spot Arbitrage:** The UI queries the subscription's live **Compute Quota/Usage**, **Azure Spot Placement Scores** (`High/Medium/Low` allocation probability), and **Azure Retail Prices** (live Spot `$/hr` vs. Pay-As-You-Go `$/hr`), presenting a ranked table of deployable regions with estimated total cost, savings percentage, and batch completion time.
5. **Choose Hugging Face Model & Launch:** Learner picks from curated, ungated, fast Hugging Face models (or supplies a custom Hugging Face model ID and optional token in Advanced mode) and launches the job (or arms the Spot-window scheduler).
6. **Ephemeral Regional AKS Lifecycle:** The Control Plane provisions a temporary AKS cluster in the selected winning region (minimal regular `System` node pool + `Spot` worker node pool or Karpenter/NAP multi-SKU Spot `NodePool`), deploys multi-architecture worker pods that pull messages from the Storage Queue (with visibility-timeout retries so Spot evictions never lose items), writes outputs to **Azure Blob Storage** and telemetry to **Cosmos DB**, and **automatically tears down the regional AKS cluster** once the queue drains (backed by an orphan-cluster max-TTL reaper).
7. **Monitor, Benchmark & Browse Outputs:** Learner watches real-time Mission Control metrics (queue drain, throughput, evictions, Spot savings), compares historical runs across ARM vs. AMD vs. Intel vs. GPU (`$/100 items` vs. `sec/item`), and inspects/exports generated images and artifacts with full per-item provenance.

## Core features (v1)
1. **CalmVault-Style Incremental Workshop Structure (`activity-1` through `activity-7` + `DEPLOYMENT_GUIDE.md`)**
   - `activity-1/`: Deploy core Control Plane Azure resources (Bicep: Storage Account with Blobs + Queues, Cosmos DB Serverless, Log Analytics) and run Control Plane locally.
   - `activity-2/`: Build multi-architecture (`linux/amd64`, `linux/arm64`, plus GPU CUDA variant) Hugging Face worker and web app images in Azure Container Registry (`az acr build`).
   - `activity-3/`: Deploy the locked-down Control Plane UI + API to Azure Container Apps with User-Assigned Managed Identity RBAC (`Compute Recommendations Role`, Quota reader, AKS contributor scoped to workshop resource group).
   - `activity-4/`: Enable the Live Quota + Spot Placement Score + Retail Pricing Arbitrage Engine and run the first **Ephemeral Regional AKS** batch **Image Generation** job end-to-end.
   - `activity-5/`: Add **Karpenter / AKS Node Autoprovisioning (NAP)** multi-SKU Spot fallback for eviction resilience (`Delete` policy handling) and **Scheduled Cheapest-Spot-Window** execution.
   - `activity-6/`: Unlock pluggable multi-modal Hugging Face pipelines (**Batch LLM Text Extraction**, **Audio Transcription**, **Scientific/Genomic Embeddings**) and the **Cross-Run Architecture FinOps Benchmark** view.
   - `activity-7/`: Automated and manual workshop cleanup, orphan AKS cluster reaper verification, and cost wrap-up.
2. **Zero-Quota-Request Arbitrage Engine**
   - Combines three Azure signals per candidate region and architecture:
     1. **Azure Compute Usage / Quota API** (`lowPriorityCores` for Spot + standard vCPU/GPU family limits) to filter out zero-quota options immediately.
     2. **Azure Spot Placement Score API** (`High`, `Medium`, `Low`, `RestrictedSkuNotAvailable`) cached for 15–30 minutes per Azure best practices.
     3. **Azure Retail Prices API** (`Spot` vs. `Consumption` Pay-As-You-Go hourly rates, plus transparent accounting for the small regular AKS System node pool overhead).
3. **Sample Data Batch Generator**
   - One-click themed dataset generator tailored to each task type (e.g., research/medical imaging prompts, industrial/product design prompts, clinical/academic text abstracts, sample spoken audio, scientific/genomic sequences) with configurable batch size (10–100+ items) pushed directly into Azure Storage Queues.
4. **Basic & Advanced Compute Configuration**
   - **Basic:** Architecture selector (`Intel`, `AMD`, `ARM64`, `GPU`) + Priority slider (`Lowest Cost` ↔ `Fastest Completion`).
   - **Advanced:** Explicit VM SKU multi-select, max Spot price cap (`$/hr` or `-1` uncapped up to standard), worker replica/node count, Availability Zones, **NAP / Karpenter multi-SKU fallback**, and **Cheapest-Spot-Window schedule** (target max `$/hr`, minimum Placement Score, latest-start deadline).
5. **Ephemeral Regional AKS Orchestrator & Safety Reaper**
   - Dynamically provisions regional AKS clusters via ARM/SDK, deploys Kubernetes Job/Deployment workers scaled to queue depth, streams lifecycle phases (`Quota Checked → Provisioning AKS → Pulling Model → Processing Queue → Draining → Deleting AKS`), and guarantees teardown on completion, cancellation, or max-TTL expiration.
6. **Pluggable Multi-Task Hugging Face Worker (CPU + ARM64 + GPU Ready)**
   - Uses ungated, compact/distilled default models so workshop runs finish in minutes even on CPU Spot VMs:
     - **Image Generation (Primary):** Distilled 1–4 step diffusion models (e.g., `stabilityai/sd-turbo`, `stabilityai/sdxl-turbo`, `segmind/tiny-sd`).
     - **Batch LLM / Structured Text Extraction:** Compact instruction models (e.g., `Qwen/Qwen2.5-0.5B-Instruct`, `HuggingFaceTB/SmolLM2-360M-Instruct`).
     - **Audio Transcription:** Compact speech models (e.g., `openai/whisper-tiny` / `distil-whisper`).
     - **Scientific / Genomic & Document Embeddings:** Compact embedding models (e.g., `BAAI/bge-small-en-v1.5`, compact nucleotide/bio transformers).
   - Advanced mode allows custom Hugging Face repo IDs and optional `HF_TOKEN` secret injection.
7. **Karpenter / AKS Node Autoprovisioning (NAP) Spot Resilience**
   - Configures diversified Spot `NodePool` constraints across compatible VM families/generations so if Azure evicts one Spot SKU (`Delete` eviction policy), replacement capacity spins up automatically while Azure Storage Queue visibility timeouts safely re-deliver any in-flight item.
8. **Scheduled "Wait-for-Cheapest-Spot-Window" Runner**
   - Background scheduler in the Control Plane that polls regional Spot prices and placement scores on an interval, holding queued jobs in `Scheduled / Waiting for Spot Window` state until target price/capacity conditions are met (or launching automatically at the user's deadline).
9. **Live Mission Control Metrics & Cross-Run Architecture Benchmarks**
   - **Live Job Telemetry:** Queue length (pending / in-flight / completed / retried), active Spot nodes & pods, throughput (`items/min`), inference latency (`sec/item`), Spot eviction & retry count, and real-time **Actual Spot Spend vs. Pay-As-You-Go Savings** (`$/image` or `$/100 items`).
   - **Historical Cross-Run Comparison:** Side-by-side charts comparing past runs across **ARM64 vs. AMD vs. Intel vs. GPU** and across Azure regions (`$/100 outputs`, `avg sec/output`, total runtime, savings %).
10. **Provenance Output Browser & Dataset Exporter**
    - Filterable gallery and artifact viewer backed by Azure Blob Storage (image grid with lightbox, JSON/transcript viewer, embedding preview) filterable by job run, task type, architecture, region, and model.
    - Click-to-inspect **Provenance Card** on every output showing input prompt/payload, output preview, Azure region, VM SKU, CPU/GPU architecture, Spot `$/hr` at execution, inference seconds, and retry count.
    - One-click bulk **ZIP + JSONL provenance manifest** download.

## Platform and suggested stack
**Match the CalmVault reference architecture** (`C:\Users\jaythakkar\Source\CalmVault`):
- **Frontend:** Vue 3 + TypeScript + Vite (SPA hosted on Azure Container Apps).
- **Control Plane Backend & Scheduler:** Node.js + Express + TypeScript on **Azure Container Apps**, authenticating to Azure APIs via **User-Assigned Managed Identity** (`@azure/identity`, `@azure/arm-containerservice`, `@azure/arm-compute`, `@azure/arm-computerecommender`).
- **Auth Gate:** Zero-friction Lab PIN middleware and/or Azure Container Apps built-in Entra ID EasyAuth.
- **Batch Worker:** Python containerized worker (PyTorch / Hugging Face `diffusers` & `transformers` / `azure-storage-queue` / `azure-storage-blob` / `azure-cosmos`), built in **Azure Container Registry (ACR)** for `linux/amd64`, `linux/arm64`, and NVIDIA CUDA.
- **Ephemeral Compute:** Regional **Azure Kubernetes Service (AKS)** clusters with Spot User Node Pools and **AKS Node Autoprovisioning (Karpenter)**.
- **Queue & Artifact Storage:** **Azure Storage Queues** (batch work items + eviction-safe visibility timeouts + poison-message handling) and **Azure Blob Storage** (generated images and task outputs).
- **Metadata & Telemetry Store:** **Azure Cosmos DB (Serverless)** storing job runs, schedule rules, Spot arbitrage snapshots, cluster lifecycle events, per-item provenance, and cross-run benchmark summaries.
- **Infrastructure as Code & Observability:** **Bicep** templates + Azure Log Analytics / Container Insights.

## Data to store
- **BatchJobs (`Cosmos DB`):** job ID, task type, configuration mode (`basic`/`advanced`), architecture, selected region, VM SKU(s), Karpenter/NAP enabled flag, schedule policy (immediate vs. Spot window thresholds/deadline), Hugging Face model ID, cluster status & resource ID, start/end timestamps, Spot vs. PAYG cost totals, eviction/retry counts, throughput summary.
- **WorkItems (`Storage Queue` + `Cosmos DB` provenance):** item ID, job ID, input prompt/source payload, status, worker node name, VM SKU, architecture, region, Spot price snapshot, inference duration (ms), attempt/eviction count, output Blob URL.
- **SpotSnapshots (`Cosmos DB` cache):** cached Spot Placement Scores and Retail Price lookups (15–30 min TTL) by region, SKU, and architecture.
- **Artifacts (`Blob Storage`):** generated PNG/WebP images, extracted JSON documents, audio transcripts, embedding vectors, and exported run bundles.

## Design and vibe
- **Guided Wizard → Live Mission Control Split:**
  - **Setup Phase:** Clean, calm, approachable step-by-step wizard (inspired by CalmVault's clarity) that walks learners through Sample Data → Basic/Advanced Compute → Live Region Arbitrage Table → Hugging Face Model & Schedule without overwhelming them.
  - **Execution & Analysis Phase:** Transitions into a crisp **Cloud Mission Control** view featuring a live cluster lifecycle timeline, real-time queue/throughput gauges, Spot vs. Pay-As-You-Go savings ticker, cross-architecture comparison charts, and a visual **Provenance Gallery**.

## Future feature ideas (post-v1)
- **"Simulate Spot Eviction" Chaos Button:** Allow workshop attendees to trigger a synthetic Spot eviction during a live run to watch Storage Queue visibility timeouts and Karpenter multi-SKU replacement self-heal in real time.
- **Custom Fine-Tuned Adapters / LoRA Weights:** Load private LoRA adapters or custom weights from Azure Blob Storage into the ephemeral AKS workers.
- **FinOps FOCUS Export:** Export historical benchmark runs in FinOps Open Cost and Usage Specification (FOCUS) format for executive TCO decks.
