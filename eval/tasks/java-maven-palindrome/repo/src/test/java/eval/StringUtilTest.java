package eval;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import org.junit.jupiter.api.Test;

class StringUtilTest {
    @Test
    void simple() {
        assertTrue(StringUtil.isPalindrome("level"));
        assertFalse(StringUtil.isPalindrome("java"));
    }

    @Test
    void ignoresCaseAndSpaces() {
        assertTrue(StringUtil.isPalindrome("Never Odd Or Even"));
        assertTrue(StringUtil.isPalindrome("A man a plan a canal Panama"));
    }
}
