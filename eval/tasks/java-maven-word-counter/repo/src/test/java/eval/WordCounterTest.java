package eval;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.Map;
import org.junit.jupiter.api.Test;

class WordCounterTest {
    @Test
    void counts() {
        Map<String, Integer> m = WordCounter.count("a B  a b c");
        assertEquals(2, m.get("a"));
        assertEquals(2, m.get("b"));
        assertEquals(1, m.get("c"));
        assertEquals(3, m.size());
    }

    @Test
    void empty() {
        assertTrue(WordCounter.count("").isEmpty());
        assertTrue(WordCounter.count("   ").isEmpty());
    }
}
