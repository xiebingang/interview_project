"""Generate a 100,000-row CSV seat file for import benchmarking and load testing."""

import csv
import sys


def generate(output_path: str = "seats_100k.csv", rows: int = 100_000) -> None:
    """Write rows across VIP, A, B, C zones."""
    zones = ["VIP", "A", "B", "C"]
    per_zone = rows // len(zones)
    with open(output_path, "w", encoding="utf-8", newline="") as f:
        writer = csv.writer(f)
        writer.writerow(["zone_code", "row_label", "seat_number"])
        for z in zones:
            for i in range(per_zone):
                row_num = (i // 100) + 1
                seat_num = (i % 100) + 1
                writer.writerow([z, f"R{row_num}", str(seat_num)])
    print(f"Generated {rows} rows -> {output_path}")


if __name__ == "__main__":
    out = sys.argv[1] if len(sys.argv) > 1 else "seats_100k.csv"
    generate(out)
