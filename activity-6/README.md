# Activity 6 — Multi-modal jobs, benchmarks and export

**Time:** ~60 minutes (several short runs; queue them back to back)
**Goal:** Run different task types on different CPU architectures, then compare real cost and speed in **Benchmarks** and export a run with its provenance manifest.

> 💸 Each run is a fresh cluster. Keep batches small (10–12 items) and use the cheapest eligible option. Several runs can run at the same time if you have Spot quota.

## What you'll learn

- The four task types and their default models.
- How architecture changes `$ per 100 outputs` and `seconds per output`.
- Why you should compare like with like.
- What the export contains.

## Task catalog

| Task card | Default model | Sample data | Output |
| --- | --- | --- | --- |
| **Image generation** | `sd-turbo` (also `sdxl-turbo`, `tiny-sd`) | Prompts | PNG |
| **Text extraction** | `Qwen2.5-0.5B-Instruct` (or `SmolLM2-360M-Instruct`) | Synthetic abstracts; extracts study size, intervention, outcome | JSON |
| **Audio transcription** | `whisper-tiny` (or `distil-whisper/distil-small.en`) | Clips from a public dummy speech dataset | JSON (`text`, `reference`) |
| **Embeddings** | `bge-small-en-v1.5` (or `all-MiniLM-L6-v2`) | Short documents (DNA sequences when **Theme** mentions `dna`/`genom`) | JSON (dimensions, norm, vector) |

Architectures: **Intel x86**, **AMD x86**, **ARM64**, **NVIDIA GPU**. The worker image is multi-arch (amd64 + arm64). The GPU option needs the CUDA worker (button: redeploy with **Advanced → Build CUDA worker** ticked; azd: `azd env set SPOTFORGE_BUILD_CUDA true`, then `azd hooks run postprovision`) and GPU Spot quota — skip it unless you have both.

## Steps

### Run a text task

1. **New run** → **Text extraction** → **Items** `20` → **Generate sample data**. Check the preview, **Continue**.
2. **Basic** → **AMD x86**, slider to **Lowest Cost** → **Find best regions** → **Continue** → **Launch**.
3. Watch it finish — expect much shorter per-item time than images.

### Compare architectures on the same task

4. Repeat with the **same task, model and item count** (e.g. **Embeddings**, 20 items) on **Intel x86**, **AMD x86** and **ARM64**, slider at **Lowest Cost**. Launch them one after another (or in parallel).
5. Optional: **Advanced** → **Custom Hugging Face model** → `owner/model-name` (checked for format and task fit). For a gated model, provide a Hugging Face token (button: redeploy with **Workshop settings → Hugging Face token**; azd: `HF_TOKEN` — see [DEPLOYMENT_GUIDE](../DEPLOYMENT_GUIDE.md#settings-and-tuning)), and tick **Use the configured Hugging Face token (for gated models)**. A per-run token is never accepted.

### Benchmarks

6. Open **Benchmarks**. Each finished run (with a selection) is a row: Run, Task, Arch, Region, SKU, Model, Items, **$/100**, **Sec/item**, Runtime, Savings, Completed.
7. Use the dropdown **Per run / Group by architecture / Group by region** and the arch/region/task filters. Four charts: **$ per 100 outputs**, **Avg seconds per output**, **Total runtime**, **Savings vs pay-as-you-go**.
8. Filter to your single task and compare Intel vs AMD vs ARM64: is the cheapest per output also the fastest?

### Gallery and export

9. **Gallery** → filter by **Task** and **Architecture**. Open a tile of each type: images in a lightbox; embeddings show **dimensions**, **norm** and a sparkline; audio shows the transcript beside the reference; text shows JSON.
10. Select a **Job** and click **Download ZIP + manifest** (or **ZIP** in **Jobs** for a finished run). Open it:

```bash
unzip -l export.zip
unzip -p export.zip manifest.jsonl | head -n 1
```

```powershell
Expand-Archive export.zip -DestinationPath export -Force
Get-ChildItem export
Get-Content export\manifest.jsonl -TotalCount 1
```

`manifest.jsonl` has one provenance record per item (model, region, SKU, architecture, Spot price, attempts, timing).

## ✅ Checkpoint

- At least two task types and two architectures completed.
- **Benchmarks** lists them and you can read **$/100** and **Sec/item** for each.
- You downloaded a ZIP and read the first manifest line.

## Discussion

1. $/100 here is *observed Spot node-hours + system pool*, not a bill. Which Azure view gives the authoritative number? (Cost Management → Cost analysis, grouped by resource group.)
2. What makes ARM64 cheaper or slower for your model? What would you change to compare fairly (item count, model, region)?
3. Why does a fast task (embeddings) often have a worse `$ per 100` than a slow one in a short run? (Fixed ~10-minute provisioning and system node cost.)
4. What would you need in a manifest to reproduce one output exactly?

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Benchmarks says *No completed runs match* | Only terminal runs with a selected option count; clear filters or finish a run. |
| ARM64 run fails on a custom model | Not every model/library supports arm64; retry on AMD/Intel. |
| Hugging Face token checkbox missing | **HF token** pill is grey: redeploy via the button with the token (signs you out), or `azd env set HF_TOKEN <token>` then `azd provision`. |
| GPU option shows no eligible rows | GPU Spot quota usually isn't granted by default. Request quota or skip. |
| Audio run fails to fetch clips | The sample dataset is fetched from Hugging Face; the preview shows when it falls back — retry later. |
| ZIP button disabled | Only terminal jobs can be exported/zipped. |

**Next:** [Activity 7 — Cleanup and the reaper](../activity-7/README.md)
