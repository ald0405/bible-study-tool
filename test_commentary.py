"""Run after make commentaries to check real source alignment."""
import unittest
import commentary


@unittest.skipUnless(commentary.DB.exists(), "Run make commentaries first")
class CommentaryTests(unittest.TestCase):
    def notes(self, book, chapter, verse):
        ref = dict(book_id=book, chapter=chapter, verse_start=verse)
        return {r["author"]: r["body"] for r in commentary.lookup(ref)["entries"]}

    def test_psalm_sections(self):
        for verse, phrase in [(1, "shepherd"), (2, "pastures"), (6, "goodness")]:
            notes = self.notes("PSA", 23, verse)
            self.assertEqual(set(notes), {"Calvin", "Spurgeon"})
            for text in notes.values():
                self.assertIn(phrase, text.lower())
            self.assertNotIn("EXPLANATORY NOTES", notes["Spurgeon"])

    def test_long_psalm(self):
        self.assertEqual(set(self.notes("PSA", 119, 176)), {"Calvin", "Spurgeon"})

    def test_coverage(self):
        self.assertIn("chosen", self.notes("EPH", 1, 4)["Calvin"])
        self.assertEqual(set(self.notes("JHN", 3, 16)), {"Calvin"})
        self.assertFalse(self.notes("REV", 1, 1))

    def test_search(self):
        self.assertTrue(commentary.lookup(query="shepherd")["entries"])
