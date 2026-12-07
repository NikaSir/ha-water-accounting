"""Keep HACS publication checks enabled without extra test dependencies."""

import json
from pathlib import Path
import re
import unittest


class HacsValidationContractTests(unittest.TestCase):
    def test_hacs_requires_core_with_panel_safe_area_support(self):
        manifest_path = Path(__file__).resolve().parents[1] / "hacs.json"
        minimum = json.loads(manifest_path.read_text(encoding="utf-8"))["homeassistant"]
        # panel_custom.async_register_panel gained handle_safe_area in Core 2026.8.2.
        self.assertRegex(minimum, r"^\d+\.\d+\.\d+$")
        self.assertGreaterEqual(tuple(map(int, minimum.split("."))), (2026, 8, 2))

    def test_hacs_job_does_not_exempt_publication_checks(self):
        source = (Path(__file__).resolve().parents[1]
                  / ".github/workflows/integration-validation.yml").read_text()
        hacs = re.search(r"^  hacs:\n(.*?)(?=^  [\w-]+:|\Z)", source, re.M | re.S)
        self.assertIsNotNone(hacs, "Required HACS job must exist")
        self.assertRegex(hacs.group(1), r"(?m)^      - uses: hacs/action@")
        self.assertRegex(hacs.group(1), r"(?m)^          category: integration$")
        self.assertNotRegex(hacs.group(1), r"(?m)^\s+ignore:",
                            "HACS must validate topics and all publication checks")


if __name__ == "__main__":
    unittest.main()
