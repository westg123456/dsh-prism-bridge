"""Independent ElementTree comparison; does not reuse the plugin parser."""
import json
import math
import re
import sys
from pathlib import Path
import xml.etree.ElementTree as ET

out = Path(sys.argv[1] if len(sys.argv) > 1 else '../validation/xml').resolve()
samples = json.loads((out / 'sample-parses.json').read_text(encoding='utf-8'))
numeric = re.compile(r'^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$')
ns = {'p': 'http://graphpad.com/prism/Prism.htm'}
checked_cells = 0
checked_subcolumns = 0
checked_row_title_columns = 0
errors = []
for entry in samples:
    xml_root = ET.parse(entry['path']).getroot()
    tables = xml_root.findall('.//p:Table', ns)
    actual_tables = entry['parsed']['tables']
    if len(tables) != len(actual_tables):
        errors.append({'path': entry['path'], 'issue': 'table count'})
        continue
    for table_index, table in enumerate(tables):
        columns = [c for c in table if c.tag.rsplit('}', 1)[-1] in ['XColumn', 'XAdvancedColumn', 'YColumn', 'YAdvancedColumn', 'RowTitlesColumn']]
        actual_columns = actual_tables[table_index]['columns']
        if len(columns) != len(actual_columns):
            errors.append({'path': entry['path'], 'issue': 'column count'})
            continue
        for column_index, column in enumerate(columns):
            kind = column.tag.rsplit('}', 1)[-1]
            returned = actual_columns[column_index]
            text_format = kind == 'RowTitlesColumn' or (kind.startswith('X') and re.search('text|label', table.attrib.get('XFormat', ''), re.I)) or re.search('text|label', column.attrib.get('Format', column.attrib.get('Type', '')), re.I)
            if kind == 'RowTitlesColumn':
                checked_row_title_columns += 1
            for sub_index, sub in enumerate(column.findall('p:Subcolumn', ns)):
                expected = []
                expected_excluded = []
                expected_attrs = []
                for cell in sub.findall('p:d', ns):
                    raw = ''.join(cell.itertext())
                    value = None if raw == '' else raw
                    if not text_format and value is not None:
                        value = value.strip()
                        if value == '':
                            value = None
                        elif numeric.fullmatch(value) and math.isfinite(float(value)):
                            value = float(value)
                    expected.append(value)
                    expected_excluded.append(cell.attrib.get('Excluded', '').lower() in ['1', 'true'])
                    expected_attrs.append(cell.attrib)
                checked_subcolumns += 1
                checked_cells += len(expected)
                if expected != returned['subcolumns'][sub_index] or expected_excluded != returned['excluded'][sub_index] or expected_attrs != returned['cellAttributes'][sub_index]:
                    errors.append({'path': entry['path'], 'table': table_index, 'column': column_index, 'subcolumn': sub_index, 'expected': expected, 'actual': returned['subcolumns'][sub_index]})
written = list(out.glob('*.pzfx'))
for file in written:
    ET.parse(file)
report = {'officialProjects': len(samples), 'checkedSubcolumns': checked_subcolumns, 'checkedCells': checked_cells, 'checkedRowTitleColumns': checked_row_title_columns, 'mismatches': len(errors), 'errors': errors, 'writtenFilesWellFormed': [file.name for file in written]}
(out / 'independent-report.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
print(json.dumps({k: v for k, v in report.items() if k != 'errors'}, ensure_ascii=False, indent=2))
assert not errors, 'Independent comparison failed'
