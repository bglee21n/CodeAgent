package eval;

import static org.junit.jupiter.api.Assertions.assertEquals;

import org.junit.jupiter.api.Test;

class NamesTest {
    @Test
    void initials() {
        assertEquals("KMS", Names.initials("kim min su"));
        assertEquals("AL", Names.initials("  Ada   Lovelace "));
        assertEquals("", Names.initials(""));
    }
}
