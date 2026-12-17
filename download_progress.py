import json
import math


def progress(message):
    print(f"FD_PROGRESS {message}", flush=True)


def transfer_message(label, received, total):
    percent = f"{min(100, 100 * received / total):.0f}% - " if total else ""
    return f"{label}: {percent}{received / (1024 * 1024):.1f} MiB received."


def details(*, title=None, eta_seconds=None, quality=None):
    value = {"etaSeconds": math.ceil(eta_seconds)
             if isinstance(eta_seconds, (int, float)) and math.isfinite(eta_seconds) and eta_seconds >= 0 else None}
    if title:
        value["title"] = title
    if quality:
        value["quality"] = quality
    print("FD_DETAILS " + json.dumps(value), flush=True)
