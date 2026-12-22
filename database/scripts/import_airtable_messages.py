"""Validate Airtable's six-column TSV. Pass --sql to stream a repeatable psql import."""

import argparse
import base64
import csv
from datetime import datetime
import json
from pathlib import Path
import re
import sys
import uuid
from zoneinfo import ZoneInfo

NAMESPACE = uuid.UUID("5221d01d-d941-4254-897a-986a4ee47331")
JAMAICA = ZoneInfo("America/Jamaica")
DATE_PATTERN = re.compile(r"([0-9]{1,2})/([0-9]{1,2})/([0-9]{4}) ([0-9]{1,2}):([0-9]{2})(am|pm)", re.I)


def read_export(path):
    records = {}
    duplicates = 0
    with path.open(newline="", encoding="utf-8-sig") as export:
        for index, row in enumerate(csv.reader(export, delimiter="\t", strict=True), start=1):
            if len(row) != 6 or any("\0" in field for field in row):
                raise ValueError(f"Record {index} does not have six valid fields")
            first, last, email, phone, message, date_text = row
            match = DATE_PATTERN.fullmatch(date_text.strip())
            if not match:
                raise ValueError(f"Record {index} has an invalid submission date")
            month, day, year, hour, minute = map(int, match.groups()[:5])
            if hour not in range(1, 13):
                raise ValueError(f"Record {index} has an invalid submission hour")
            try:
                submitted_at = datetime(
                    year, month, day, hour % 12 + 12 * (match[6].lower() == "pm"), minute, tzinfo=JAMAICA
                ).isoformat()
            except ValueError:
                raise ValueError(f"Record {index} has an invalid submission date") from None
            fields = [first, last, email, phone, message, submitted_at]
            canonical = json.dumps(fields, ensure_ascii=False, separators=(",", ":"))
            submission_id = str(uuid.uuid5(NAMESPACE, canonical))
            if submission_id in records:
                duplicates += 1
            records[submission_id] = dict(
                submission_id=submission_id, first_name=first, last_name=last, email=email,
                telephone=phone or None, message=message, submitted_at=submitted_at,
            )
    if not records:
        raise ValueError("The export has no messages")
    return records, duplicates


def stream_sql(records):
    print("""BEGIN;
CREATE TEMP TABLE airtable_message_import (payload TEXT NOT NULL) ON COMMIT DROP;
COPY airtable_message_import (payload) FROM STDIN;""")
    # Single-line base64 keeps tabs, backslashes and multiline quotes out of psql's COPY syntax.
    for record in records.values():
        print(base64.b64encode(json.dumps(record, ensure_ascii=False).encode()).decode("ascii"))
    print(r"""\.
WITH imported AS (
    INSERT INTO public.website_contact_messages (
        submission_id, first_name, last_name, email, telephone, message, submitted_at, source
    )
    SELECT row.submission_id, row.first_name, row.last_name, row.email, row.telephone, row.message,
           row.submitted_at, 'airtable'
    FROM airtable_message_import staging
    CROSS JOIN LATERAL jsonb_to_record(convert_from(decode(staging.payload, 'base64'), 'UTF8')::JSONB)
        AS row(submission_id UUID, first_name TEXT, last_name TEXT, email TEXT,
               telephone TEXT, message TEXT, submitted_at TIMESTAMPTZ)
    ON CONFLICT (submission_id) DO NOTHING
    RETURNING 1
)
SELECT COUNT(*) AS inserted, (SELECT COUNT(*) FROM airtable_message_import) - COUNT(*) AS already_present
FROM imported;
COMMIT;""")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("export", type=Path)
    parser.add_argument("--sql", action="store_true", help="Write the private import to psql over stdin")
    args = parser.parse_args()
    try:
        records, duplicates = read_export(args.export)
    except (csv.Error, OSError, ValueError) as error:
        parser.exit(1, f"{error}\n")
    print(f"{len(records)} unique messages, {duplicates} duplicate rows in the export.", file=sys.stderr)
    if args.sql:
        stream_sql(records)


if __name__ == "__main__":
    main()
