package eval;

public final class Range {
    private Range() {}

    /** value 를 [min, max] 안으로 */
    public static int clamp(int value, int min, int max) {
        if (value < min) {
            return max;
        }
        if (value > max) {
            return min;
        }
        return value;
    }
}
