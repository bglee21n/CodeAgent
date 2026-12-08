package eval;

import static org.junit.jupiter.api.Assertions.assertEquals;

import org.junit.jupiter.api.Test;

class MathUtilTest {
    @Test
    void positive() {
        assertEquals(9, MathUtil.max(new int[] {3, 9, 1}));
    }

    @Test
    void negative() {
        assertEquals(-2, MathUtil.max(new int[] {-5, -2, -7}));
    }
}
