package eval;

public final class StringUtil {
    private StringUtil() {}

    public static boolean isPalindrome(String text) {
        String reversed = new StringBuilder(text).reverse().toString();
        return text.equals(reversed);
    }
}
