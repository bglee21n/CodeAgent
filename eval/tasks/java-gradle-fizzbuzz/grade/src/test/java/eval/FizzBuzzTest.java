package eval;

import static org.junit.jupiter.api.Assertions.assertEquals;

import org.junit.jupiter.api.Test;

class FizzBuzzTest {
    @Test
    void says() {
        assertEquals("1", FizzBuzz.say(1));
        assertEquals("Fizz", FizzBuzz.say(9));
        assertEquals("Buzz", FizzBuzz.say(10));
        assertEquals("FizzBuzz", FizzBuzz.say(30));
    }
}
