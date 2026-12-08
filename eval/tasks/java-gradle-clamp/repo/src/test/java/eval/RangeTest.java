package eval;

import static org.junit.jupiter.api.Assertions.assertEquals;

import org.junit.jupiter.api.Test;

class RangeTest {
    @Test
    void clamps() {
        assertEquals(5, Range.clamp(5, 0, 10));
        assertEquals(0, Range.clamp(-3, 0, 10));
        assertEquals(10, Range.clamp(42, 0, 10));
    }
}
