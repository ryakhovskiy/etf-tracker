package database

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

// The frontend builds CSV exports in the browser (frontend/lib/csv-export.ts). Its
// golden test writes, for every case <NN-name>, three files into csvExportGoldenDir:
//
//	<case>.csv            the exact exported bytes (BOM/CRLF/Windows-1252 included)
//	<case>.settings.json  the on-screen CSVSettings used for the export (API shape)
//	<case>.expected.json  the seeded instruments and what every row must parse to
//
// This test is the Go side of that contract: it feeds every committed file through
// the real import path (DecodeCSVSettings, ParseCSV, ParseImport) and requires that
// the export round-trips. Changing one byte of a .csv on either side breaks it.
const csvExportGoldenDir = "testdata/csv-export"

type goldenInstrument struct {
	Ticker string `json:"ticker"`
	Name   string `json:"name"`
	ISIN   string `json:"isin"`
	Type   string `json:"type"`
}
type goldenFields struct {
	Date     string `json:"date"`
	ISIN     string `json:"isin"`
	Ticker   string `json:"ticker"`
	Name     string `json:"name"`
	Quantity string `json:"quantity"`
	Price    string `json:"price"`
	Total    string `json:"total"`
}
type goldenRow struct {
	RowNumber  int          `json:"rowNumber"`
	Status     string       `json:"status"`
	Instrument *string      `json:"instrument"`
	Fields     goldenFields `json:"fields"`
}
type goldenExpected struct {
	Instruments []goldenInstrument `json:"instruments"`
	Rows        []goldenRow        `json:"rows"`
}

// goldenCases lists the case names in dir and reports orphaned or unknown files.
func goldenCases(dir string) ([]string, []string) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, []string{"cannot read golden directory: " + err.Error()}
	}
	suffixes := []string{".csv", ".settings.json", ".expected.json"}
	files := map[string]map[string]bool{}
	var problems []string
	for _, e := range entries {
		matched := false
		for _, suffix := range suffixes {
			if name, ok := strings.CutSuffix(e.Name(), suffix); ok && !e.IsDir() {
				if files[name] == nil {
					files[name] = map[string]bool{}
				}
				files[name][suffix] = true
				matched = true
				break
			}
		}
		if !matched {
			problems = append(problems, "unexpected file in golden directory: "+e.Name())
		}
	}
	cases := make([]string, 0, len(files))
	for name, have := range files {
		for _, suffix := range suffixes {
			if !have[suffix] {
				problems = append(problems, fmt.Sprintf("%s: missing %s%s", name, name, suffix))
			}
		}
		cases = append(cases, name)
	}
	sort.Strings(cases)
	if len(cases) == 0 {
		problems = append(problems, "golden directory holds no cases")
	}
	return cases, problems
}

func decodeStrict(raw []byte, v any) error {
	d := json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	if err := d.Decode(v); err != nil {
		return err
	}
	if d.More() {
		return fmt.Errorf("trailing data after the JSON document")
	}
	return nil
}

// sameNumber compares decimals by their scaled integer value, so "1.5" equals
// "1.500000". Values the importer cannot parse are compared as text.
func sameNumber(got, want string, scale int) bool {
	g, ge := parseDecimal(got, scale)
	w, we := parseDecimal(want, scale)
	if ge != nil || we != nil {
		return got == want
	}
	return g == w
}

func goldenStore(t testing.TB) (*Store, int64) {
	t.Helper()
	s, err := Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	ctx := context.Background()
	if _, err := s.UpsertGoogleUser(ctx, "alice", "alice@example.com", "alice", ""); err != nil {
		t.Fatal(err)
	}
	// The migrations seed instruments with WKNs. Start from an empty shared table so
	// that every instrument comes from the case itself (WKN NULL, as exported titles
	// are identified by ISIN only).
	if _, err := s.db.ExecContext(ctx, "DELETE FROM instruments"); err != nil {
		t.Fatal(err)
	}
	p, err := s.SavePortfolio(ctx, "alice", 0, "Golden")
	if err != nil {
		t.Fatal(err)
	}
	return s, p.ID
}

// checkGoldenCase returns every way in which the committed export of one case
// fails to round-trip through the real import path.
func checkGoldenCase(t testing.TB, dir, name string) []string {
	t.Helper()
	var problems []string
	failf := func(format string, args ...any) {
		problems = append(problems, name+": "+fmt.Sprintf(format, args...))
	}
	data, err := os.ReadFile(filepath.Join(dir, name+".csv"))
	if err != nil {
		return []string{name + ": " + err.Error()}
	}
	rawSettings, err := os.ReadFile(filepath.Join(dir, name+".settings.json"))
	if err != nil {
		return []string{name + ": " + err.Error()}
	}
	rawExpected, err := os.ReadFile(filepath.Join(dir, name+".expected.json"))
	if err != nil {
		return []string{name + ": " + err.Error()}
	}
	settings, err := DecodeCSVSettings(rawSettings)
	if err != nil {
		return []string{fmt.Sprintf("%s: settings rejected by the API decoder: %v", name, err)}
	}
	var expected goldenExpected
	if err := decodeStrict(rawExpected, &expected); err != nil {
		return []string{fmt.Sprintf("%s: expected.json: %v", name, err)}
	}
	if len(expected.Rows) == 0 {
		return []string{name + ": expected.json lists no rows"}
	}

	s, portfolio := goldenStore(t)
	ctx := context.Background()
	ids := map[string]int64{}
	for _, in := range expected.Instruments {
		res, err := s.db.ExecContext(ctx, "INSERT INTO instruments(type,name,ticker,isin,wkn,source) VALUES (?,?,?,?,NULL,'SEED')", in.Type, in.Name, in.Ticker, in.ISIN)
		if err != nil {
			return []string{fmt.Sprintf("%s: seeding instrument %s: %v", name, in.ISIN, err)}
		}
		id, err := res.LastInsertId()
		if err != nil {
			t.Fatal(err)
		}
		ids[in.ISIN] = id
		if _, err := s.db.ExecContext(ctx, "INSERT INTO portfolio_items(portfolio_id,instrument_id) VALUES (?,?)", portfolio, id); err != nil {
			t.Fatal(err)
		}
	}

	// What the parser reads from the file, before the importer resolves instruments
	// (which replaces ticker and name with the stored ones).
	_, parsed, err := ParseCSV(data, settings)
	if err != nil {
		return []string{fmt.Sprintf("%s: ParseCSV: %v", name, err)}
	}
	if len(parsed) != len(expected.Rows) {
		return []string{fmt.Sprintf("%s: parsed %d rows, expected %d", name, len(parsed), len(expected.Rows))}
	}
	for i, want := range expected.Rows {
		got := parsed[i]
		g, w := got.Fields, want.Fields
		if got.RowNumber != want.RowNumber {
			failf("row %d: rowNumber %d, expected %d", i+1, got.RowNumber, want.RowNumber)
		}
		if g.Date != w.Date || g.ISIN != w.ISIN || g.Ticker != w.Ticker || g.Name != w.Name {
			failf("row %d: parsed date/isin/ticker/name %q/%q/%q/%q, expected %q/%q/%q/%q", i+1, g.Date, g.ISIN, g.Ticker, g.Name, w.Date, w.ISIN, w.Ticker, w.Name)
		}
		if g.WKN != "" {
			failf("row %d: the export must never write a WKN, parsed %q", i+1, g.WKN)
		}
		if !sameNumber(g.Quantity, w.Quantity, 6) || !sameNumber(g.Price, w.Price, 4) || !sameNumber(g.Total, w.Total, 2) {
			failf("row %d: parsed quantity/price/total %q/%q/%q, expected %q/%q/%q", i+1, g.Quantity, g.Price, g.Total, w.Quantity, w.Price, w.Total)
		}
	}

	// First import into a portfolio without transactions.
	preview, err := s.ParseImport(ctx, "alice", portfolio, data, settings)
	if err != nil {
		return append(problems, fmt.Sprintf("%s: ParseImport: %v", name, err))
	}
	wantErrors := 0
	for i, want := range expected.Rows {
		if i >= len(preview.Rows) {
			break
		}
		row := preview.Rows[i]
		switch want.Status {
		case "OK":
			if want.Instrument == nil {
				failf("row %d: status OK needs an instrument", i+1)
			} else if row.Instrument == nil || row.Instrument.ISIN != *want.Instrument {
				failf("row %d: resolved to %+v, expected instrument %s", i+1, row.Instrument, *want.Instrument)
			}
			if row.Status != "OK" || len(row.Errors) != 0 || !row.Include {
				failf("row %d: status %s errors %v, expected a clean OK row", i+1, row.Status, row.Errors)
			}
		case "ERROR":
			wantErrors++
			if want.Instrument != nil {
				failf("row %d: status ERROR must not name an instrument", i+1)
			}
			if row.Status != "ERROR" || row.Instrument != nil || row.Errors["isin"] == "" {
				failf("row %d: status %s instrument %+v errors %v, expected the ISIN error row of a title without ISIN", i+1, row.Status, row.Instrument, row.Errors)
			}
		default:
			failf("row %d: unknown expected status %q", i+1, want.Status)
		}
	}
	if preview.Summary.Errors != wantErrors {
		failf("summary reports %d error rows, expected %d", preview.Summary.Errors, wantErrors)
	}

	// Seed the exported lines as the portfolio's transactions (one per date, as the
	// importer groups) and import the same file again: every row must be a duplicate.
	transactions := map[string]int64{}
	seeded := 0
	for i, want := range expected.Rows {
		if want.Status != "OK" || want.Instrument == nil {
			continue
		}
		instrument, ok := ids[*want.Instrument]
		if !ok {
			failf("row %d: instrument %s is not listed in instruments", i+1, *want.Instrument)
			continue
		}
		q, qe := parseDecimal(want.Fields.Quantity, 6)
		p, pe := parseDecimal(want.Fields.Price, 4)
		a, ae := parseDecimal(want.Fields.Total, 2)
		if qe != nil || pe != nil || ae != nil {
			failf("row %d: expected numbers are not storable: %v %v %v", i+1, qe, pe, ae)
			continue
		}
		tx := transactions[want.Fields.Date]
		if tx == 0 {
			res, err := s.db.ExecContext(ctx, "INSERT INTO transactions(portfolio_id,trade_date,source) VALUES (?,?,'MANUAL')", portfolio, want.Fields.Date)
			if err != nil {
				t.Fatal(err)
			}
			if tx, err = res.LastInsertId(); err != nil {
				t.Fatal(err)
			}
			transactions[want.Fields.Date] = tx
		}
		if _, err := s.db.ExecContext(ctx, "INSERT INTO transaction_lines(transaction_id,instrument_id,amount_eur_e2,quantity_e6,price_eur_e4) VALUES (?,?,?,?,?)", tx, instrument, a, q, p); err != nil {
			t.Fatal(err)
		}
		seeded++
	}
	again, err := s.ParseImport(ctx, "alice", portfolio, data, settings)
	if err != nil {
		return append(problems, fmt.Sprintf("%s: second ParseImport: %v", name, err))
	}
	if len(again.Rows) != len(expected.Rows) {
		return append(problems, fmt.Sprintf("%s: second import parsed %d rows, expected %d", name, len(again.Rows), len(expected.Rows)))
	}
	duplicates := 0
	for i, want := range expected.Rows {
		row := again.Rows[i]
		switch want.Status {
		case "OK":
			if row.Status != "DUPLICATE" {
				failf("row %d: re-import status %s, expected DUPLICATE", i+1, row.Status)
			} else {
				duplicates++
			}
		case "ERROR":
			if row.Status != "ERROR" {
				failf("row %d: re-import status %s, expected ERROR", i+1, row.Status)
			}
		}
	}
	if duplicates != seeded {
		failf("re-import flagged %d duplicates, expected %d", duplicates, seeded)
	}
	return problems
}

func checkGoldenDir(t testing.TB, dir string) []string {
	t.Helper()
	cases, problems := goldenCases(dir)
	for _, name := range cases {
		problems = append(problems, checkGoldenCase(t, dir, name)...)
	}
	return problems
}

// TestCSVExportGolden runs the committed frontend export files through the real
// import path.
func TestCSVExportGolden(t *testing.T) {
	cases, _ := goldenCases(csvExportGoldenDir)
	if problems := checkGoldenDir(t, csvExportGoldenDir); len(problems) > 0 {
		t.Fatal("export contract broken:\n" + strings.Join(problems, "\n"))
	}
	t.Logf("%d export cases round-trip through the import parser", len(cases))
}

// TestCSVExportGoldenHarness proves that the check above is not vacuous: a
// hand-written case passes, and each kind of drift makes it fail.
func TestCSVExportGoldenHarness(t *testing.T) {
	settings := DefaultCSVSettings()
	settings.Mapping["ticker"] = nil
	settings.Mapping["wkn"] = nil
	rawSettings, err := json.Marshal(settings)
	if err != nil {
		t.Fatal(err)
	}
	const apple, msci = "US0378331005", "IE00B4X9L533"
	csv := "\ufeffISIN;Name;Amount;Open Price;Date;Total Invest\r\n" +
		apple + ";Apple;1,5;100;01.03.2024;150\r\n" +
		apple + ";Apple;2;110,5;01.03.2024;221\r\n" +
		msci + ";\"Core; \"\"World\"\"\";3;20;02.03.2024;60\r\n" +
		";No ISIN;1;5;03.03.2024;5\r\n"
	instruments := `[{"ticker":"AAPL","name":"Apple","isin":"` + apple + `","type":"STOCK"},{"ticker":"EUNL","name":"Core; \"World\"","isin":"` + msci + `","type":"ETF"}]`
	row := func(n int, status, instrument, date, isin, name, q, p, total string) string {
		inst := "null"
		if instrument != "" {
			inst = `"` + instrument + `"`
		}
		return fmt.Sprintf(`{"rowNumber":%d,"status":%q,"instrument":%s,"fields":{"date":%q,"isin":%q,"ticker":"","name":%q,"quantity":%q,"price":%q,"total":%q}}`, n, status, inst, date, isin, name, q, p, total)
	}
	expected := `{"instruments":` + instruments + `,"rows":[` +
		row(2, "OK", apple, "2024-03-01", apple, "Apple", "1.500000", "100.0000", "150.00") + `,` +
		row(3, "OK", apple, "2024-03-01", apple, "Apple", "2.000000", "110.5000", "221.00") + `,` +
		row(4, "OK", msci, "2024-03-02", msci, `Core; "World"`, "3.000000", "20.0000", "60.00") + `,` +
		row(5, "ERROR", "", "2024-03-03", "", "No ISIN", "1.000000", "5.0000", "5.00") + `]}`

	write := func(t *testing.T, dir, name string, content []byte) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, name), content, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	build := func(t *testing.T, mutate func(csv, settings, expected []byte) ([]byte, []byte, []byte)) string {
		t.Helper()
		dir := t.TempDir()
		c, s, e := []byte(csv), rawSettings, []byte(expected)
		if mutate != nil {
			c, s, e = mutate(c, s, e)
		}
		write(t, dir, "01-case.csv", c)
		write(t, dir, "01-case.settings.json", s)
		write(t, dir, "01-case.expected.json", e)
		return dir
	}
	replace := func(b []byte, old, new string) []byte {
		if !bytes.Contains(b, []byte(old)) {
			t.Fatalf("test bug: %q not found", old)
		}
		return bytes.Replace(b, []byte(old), []byte(new), 1)
	}

	if problems := checkGoldenDir(t, build(t, nil)); len(problems) > 0 {
		t.Fatalf("the reference case must pass:\n%s", strings.Join(problems, "\n"))
	}
	drift := map[string]func(csv, settings, expected []byte) ([]byte, []byte, []byte){
		"changed price byte in the csv": func(c, s, e []byte) ([]byte, []byte, []byte) {
			return replace(c, "110,5", "110,6"), s, e
		},
		"changed ISIN in the csv": func(c, s, e []byte) ([]byte, []byte, []byte) {
			return replace(c, apple+";Apple;2;", msci+";Apple;2;"), s, e
		},
		"broken quote doubling in the csv": func(c, s, e []byte) ([]byte, []byte, []byte) {
			return replace(c, "\"Core; \"\"World\"\"\"", "\"Core; \"World\"\""), s, e
		},
		"empty csv": func(c, s, e []byte) ([]byte, []byte, []byte) {
			return nil, s, e
		},
		"expected quantity changed": func(c, s, e []byte) ([]byte, []byte, []byte) {
			return c, s, replace(e, `"quantity":"3.000000"`, `"quantity":"3.000001"`)
		},
		"csv name gained a formula guard": func(c, s, e []byte) ([]byte, []byte, []byte) {
			return replace(c, ";Apple;1,5;", ";'=Apple;1,5;"), s, e
		},
		"settings with another delimiter": func(c, s, e []byte) ([]byte, []byte, []byte) {
			return c, replace(s, `"delimiter":";"`, `"delimiter":"|"`), e
		},
		"unmapped ISIN row expected to resolve": func(c, s, e []byte) ([]byte, []byte, []byte) {
			return c, s, replace(replace(e, `"status":"ERROR","instrument":null`, `"status":"OK","instrument":"`+apple+`"`), `"isin":""`, `"isin":"`+apple+`"`)
		},
		"unknown field in expected": func(c, s, e []byte) ([]byte, []byte, []byte) {
			return c, s, replace(e, `"rowNumber":2`, `"rowNumber":2,"extra":1`)
		},
	}
	names := make([]string, 0, len(drift))
	for name := range drift {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		t.Run(name, func(t *testing.T) {
			problems := checkGoldenDir(t, build(t, drift[name]))
			if len(problems) == 0 {
				t.Fatal("drift went unnoticed")
			}
			t.Log(strings.Join(problems, "\n"))
		})
	}
	t.Run("missing sibling file", func(t *testing.T) {
		dir := build(t, nil)
		if err := os.Remove(filepath.Join(dir, "01-case.settings.json")); err != nil {
			t.Fatal(err)
		}
		if problems := checkGoldenDir(t, dir); len(problems) == 0 {
			t.Fatal("missing settings file went unnoticed")
		}
	})
	t.Run("orphan json", func(t *testing.T) {
		dir := build(t, nil)
		write(t, dir, "02-orphan.expected.json", []byte(expected))
		if problems := checkGoldenDir(t, dir); len(problems) == 0 {
			t.Fatal("orphan file went unnoticed")
		}
	})
	t.Run("empty directory", func(t *testing.T) {
		if problems := checkGoldenDir(t, t.TempDir()); len(problems) == 0 {
			t.Fatal("empty directory passed")
		}
	})
}

// TestCSVExportSkipLinesHazard pins the parser behaviour behind the export pop-up's
// hint for Skip leading lines > 0: the export writes no leading lines, so importing
// it with the same settings discards its first physical lines (here the header).
// Every golden case with a header row must show it, and at least one must exist.
func TestCSVExportSkipLinesHazard(t *testing.T) {
	cases, problems := goldenCases(csvExportGoldenDir)
	if len(problems) > 0 {
		t.Fatal(strings.Join(problems, "\n"))
	}
	checked := 0
	for _, name := range cases {
		data, err := os.ReadFile(filepath.Join(csvExportGoldenDir, name+".csv"))
		if err != nil {
			t.Fatal(err)
		}
		raw, err := os.ReadFile(filepath.Join(csvExportGoldenDir, name+".settings.json"))
		if err != nil {
			t.Fatal(err)
		}
		settings, err := DecodeCSVSettings(raw)
		if err != nil {
			t.Fatal(err)
		}
		if !settings.HeaderRow {
			continue
		}
		_, clean, err := ParseCSV(data, settings)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		settings.SkipLines = 1
		_, skipped, err := ParseCSV(data, settings)
		if err == nil && len(skipped) == len(clean) {
			t.Fatalf("%s: Skip lines = 1 did not lose anything; the export hint would be wrong (%d rows)", name, len(clean))
		}
		checked++
	}
	if checked == 0 {
		t.Fatal("no golden case has a header row, so the Skip lines hazard is not exercised")
	}
	t.Logf("%d header cases lose rows when Skip lines = 1", checked)
}
