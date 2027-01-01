package com.pocketpalai.ragu.check;

import android.app.Instrumentation;
import android.content.Context;
import android.os.Bundle;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.InputStream;
import java.lang.reflect.Constructor;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.List;

/**
 * Self-contained instrumentation runner for the native Ragu index.
 *
 * It uses only the Android framework and reflection so the test APK can be
 * built offline with aapt2/javac/d8 without Gradle or androidx.test artifacts.
 * The target app supplies com.pocketpalai.ragu.* classes; the fixture comes
 * from this APK's assets.
 */
public class RaguDeviceInstrumentation extends Instrumentation {
    private static final String TAG = "RaguDeviceCheck";

    @Override
    public void onCreate(Bundle arguments) {
        super.onCreate(arguments);
        start();
    }

    @Override
    public void onStart() {
        Bundle result = new Bundle();
        int code = 0;
        try {
            runChecks();
            result.putString("status", "passed");
            Log.i(TAG, "PASS");
        } catch (Throwable error) {
            code = 1;
            result.putString("status", "failed");
            result.putString("error", describe(error));
            Log.e(TAG, "FAIL: " + describe(error), error);
        }
        finish(code, result);
    }

    private void runChecks() throws Exception {
        Context target = getTargetContext();
        Context test = getContext();
        ClassLoader loader = target.getClassLoader();
        Class<?> importerClass = load(loader, "com.pocketpalai.ragu.RaguIndexImporter");

        File directory = new File(
                target.getCacheDir(), "ragu-device-check-" + System.nanoTime());
        Object importer = importerClass
                .getConstructor(Context.class, File.class)
                .newInstance(target, directory);
        JSONObject fixture = new JSONObject(readAsset(test, "fixture.json"));
        byte[] fixtureBytes = readAssetBytes(test, "ragu-fixture.db");
        File database = (File) invoke(importer, "getDatabaseFile");
        if (!database.getParentFile().equals(directory)) {
            fail("importer database is outside its private directory: " + database);
        }

        Object metadata;
        try (InputStream input = new ByteArrayInputStream(fixtureBytes)) {
            metadata = invoke(importer, "import", new Class<?>[] {InputStream.class}, input);
        }
        assertEq("embedder", fixture.getString("embedder"), invoke(metadata, "getEmbedder"));
        assertEq("layout", "android-1", invoke(metadata, "getLayout"));
        assertEq("vectorDimensions", 4096, invoke(metadata, "getVectorDimensions"));
        assertEq("documents", 4, invoke(metadata, "getDocuments"));
        assertEq("pages", 5, invoke(metadata, "getPages"));
        assertTrue("database file exists", database.isFile());

        Object index = invoke(importer, "open");
        try {
            Object reported = invoke(index, "metadata");
            assertEq("reported embedder", fixture.getString("embedder"), invoke(reported, "getEmbedder"));
            assertEq("reported pages", 5, invoke(reported, "getPages"));

            JSONArray queries = fixture.getJSONArray("queries");
            for (int position = 0; position < queries.length(); position++) {
                JSONObject query = queries.getJSONObject(position);
                float[] vector = vector(fixture, query.getString("vector"));
                List<?> sources = search(index, vector, "all");
                assertTrue(query.getString("id") + " returned sources", !sources.isEmpty());
                Object first = sources.get(0);
                assertEq(
                        query.getString("id") + " top path",
                        query.getString("expected_path"),
                        invoke(first, "getPath"));
                if ("es-tax".equals(query.getString("id"))) {
                    assertTrue("es-tax has two pages", sources.size() >= 2);
                    Object second = sources.get(1);
                    assertEq("es-tax second path", query.getString("expected_path"),
                            invoke(second, "getPath"));
                    assertEq("es-tax second page", 2, invoke(second, "getPage"));
                    double expected = 127.0 / Math.sqrt(127.0 * 127.0 + 7.0 * 7.0);
                    double actual = ((Number) invoke(second, "getScore")).doubleValue();
                    assertTrue("es-tax second score " + actual,
                            Math.abs(actual - expected) < 1e-6);
                }
                if ("en-invoice".equals(query.getString("id"))) {
                    assertEq("invoice kind", "mail", invoke(first, "getKind"));
                    assertEq("invoice subject", "Consulting invoice",
                            invoke(first, "getMailSubject"));
                    assertEq("invoice sender", "billing@example.test",
                            invoke(first, "getMailFrom"));
                    assertEq("invoice date", "2026-01-04T10:00:00+00:00",
                            invoke(first, "getMailDate"));
                    assertEq("invoice thread", "thread-invoice",
                            invoke(first, "getMailThread"));
                }
            }

            List<?> mailOnly = search(index, vector(fixture, "invoice"), "mail");
            assertEq("mail scope count", 1, mailOnly.size());
            assertEq("mail scope path", "/fixture/Mail/invoice.eml",
                    invoke(mailOnly.get(0), "getPath"));
            List<?> documentsOnly = search(index, vector(fixture, "invoice"), "document");
            assertEq("document scope count", 4, documentsOnly.size());
            for (Object source : documentsOnly) {
                assertTrue("document scope excludes mail",
                        !"mail".equals(invoke(source, "getKind")));
            }

            List<?> balanced = search(index, vector(fixture, "invoice"), "balanced");
            assertTrue("balanced search returns sources", balanced.size() >= 2);
            assertEq("balanced first kind", "document", invoke(balanced.get(0), "getKind"));
            assertTrue("balanced sources include mail alongside documents",
                    balanced.stream().limit(3).anyMatch(source -> {
                        try {
                            return "mail".equals(invoke(source, "getKind"));
                        } catch (Exception error) {
                            throw new RuntimeException(error);
                        }
                    }));

            List<?> lease = find(index, "Kaution", 20);
            assertEq("FTS Kaution count", 1, lease.size());
            assertEq("FTS Kaution path", "/fixture/documents/Wohnung/Mietvertrag.pdf",
                    invoke(lease.get(0), "getPath"));
            assertEq("FTS Kaution route", "L", invoke(lease.get(0), "getRoute"));
            assertTrue("FTS Kaution text",
                    String.valueOf(invoke(lease.get(0), "getText")).contains("Kaution"));

            List<?> invoice = find(index, "INV-2026-042", 20);
            assertEq("FTS invoice count", 1, invoice.size());
            assertEq("FTS invoice kind", "mail", invoke(invoice.get(0), "getKind"));
            assertEq("FTS invoice route", "M", invoke(invoice.get(0), "getRoute"));
            assertEq("FTS invoice sender", "billing@example.test",
                    invoke(invoice.get(0), "getMailFrom"));

            List<?> amount = find(index, "\"1.234,56\"", 20);
            assertEq("FTS amount count", 1, amount.size());
            assertEq("FTS amount page", 2, invoke(amount.get(0), "getPage"));

            expectThrows(IllegalArgumentException.class, () -> find(index, "AND", 20));
        } finally {
            invoke(index, "close");
        }

        byte[] before = readAll(database);
        expectThrows(Exception.class, () -> {
            try (InputStream invalid = new ByteArrayInputStream(
                    "broken index".getBytes(StandardCharsets.UTF_8))) {
                invoke(importer, "import", new Class<?>[] {InputStream.class}, invalid);
            }
        });
        assertTrue("failed import preserves existing index",
                Arrays.equals(before, readAll(database)));
        File[] left = directory.listFiles();
        if (left != null) {
            for (File file : left) {
                assertTrue("temporary import file left behind: " + file.getName(),
                        !file.getName().endsWith(".tmp"));
            }
        }
        Object deleted = invoke(importer, "delete");
        assertEq("delete returns true", Boolean.TRUE, deleted);
        assertEq("delete is idempotent", Boolean.TRUE, invoke(importer, "delete"));
        assertTrue("database removed", !database.exists());
        deleteRecursively(directory);
    }

    private List<?> search(Object index, float[] vector, String scope) throws Exception {
        Object value = invoke(index, "search",
                new Class<?>[] {float[].class, String.class, int.class, int.class},
                vector, scope, 20, 80);
        return (List<?>) value;
    }

    private List<?> find(Object index, String query, int limit) throws Exception {
        Object value = invoke(index, "find",
                new Class<?>[] {String.class, int.class}, query, limit);
        return (List<?>) value;
    }

    private float[] vector(JSONObject fixture, String name) throws Exception {
        int dimensions = fixture.getInt("dimensions");
        assertEquals("fixture dimensions", 4096, dimensions);
        JSONObject sparse = fixture.getJSONObject("vectors").getJSONObject(name);
        float[] vector = new float[dimensions];
        for (java.util.Iterator<String> keys = sparse.keys(); keys.hasNext(); ) {
            String key = keys.next();
            vector[Integer.parseInt(key)] = (float) sparse.getDouble(key);
        }
        return vector;
    }

    private Class<?> load(ClassLoader loader, String name) throws Exception {
        try {
            return Class.forName(name, true, loader);
        } catch (ClassNotFoundException first) {
            try {
                return Class.forName(name);
            } catch (ClassNotFoundException second) {
                fail("installed APK does not expose " + name
                        + " (production Ragu overlay is not in this APK): " + first);
                return null;
            }
        }
    }

    private Object invoke(Object target, String name) throws Exception {
        return invoke(target, name, new Class<?>[0]);
    }

    private Object invoke(Object target, String name, Class<?>[] types, Object... args)
            throws Exception {
        Method method = target.getClass().getMethod(name, types);
        return unwrap(method.invoke(target, args));
    }

    private Object unwrap(Object value) throws Exception {
        if (value instanceof InvocationTargetException) {
            Throwable cause = ((InvocationTargetException) value).getCause();
            if (cause instanceof Exception) {
                throw (Exception) cause;
            }
            throw new RuntimeException(cause);
        }
        return value;
    }

    private void expectThrows(Class<? extends Throwable> expected, ThrowingRunnable body)
            throws Exception {
        try {
            body.run();
        } catch (Throwable error) {
            Throwable unwrapped = error;
            while (unwrapped instanceof InvocationTargetException
                    && unwrapped.getCause() != null) {
                unwrapped = unwrapped.getCause();
            }
            if (expected.isInstance(unwrapped)) {
                return;
            }
            fail("expected " + expected.getSimpleName() + " but got " + describe(unwrapped));
        }
        fail("expected " + expected.getSimpleName() + " but nothing was thrown");
    }

    private static byte[] readAll(File file) throws Exception {
        try (InputStream input = new java.io.FileInputStream(file);
             ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[8192];
            int read;
            while ((read = input.read(buffer)) != -1) {
                output.write(buffer, 0, read);
            }
            return output.toByteArray();
        }
    }

    private static byte[] readAssetBytes(Context context, String name) throws Exception {
        try (InputStream input = context.getAssets().open(name)) {
            ByteArrayOutputStream output = new ByteArrayOutputStream();
            byte[] buffer = new byte[8192];
            int read;
            while ((read = input.read(buffer)) != -1) {
                output.write(buffer, 0, read);
            }
            return output.toByteArray();
        }
    }

    private static String readAsset(Context context, String name) throws Exception {
        return new String(readAssetBytes(context, name), StandardCharsets.UTF_8);
    }

    private static void deleteRecursively(File file) {
        File[] children = file.listFiles();
        if (children != null) {
            for (File child : children) {
                deleteRecursively(child);
            }
        }
        file.delete();
    }

    private static void fail(String message) {
        throw new AssertionError(message);
    }

    private static void assertTrue(String message, boolean condition) {
        if (!condition) {
            fail(message);
        }
    }

    private static void assertEquals(String message, Object expected, Object actual) {
        if (expected == null ? actual != null : !expected.equals(actual)) {
            fail(message + ": expected " + expected + " but got " + actual);
        }
    }

    private static void assertEq(String message, Object expected, Object actual) {
        assertEquals(message, expected, actual);
    }

    private static String describe(Throwable error) {
        StringBuilder builder = new StringBuilder(
                error.getClass().getName() + ": " + error.getMessage());
        Throwable cause = error.getCause();
        if (cause != null && cause != error) {
            builder.append(" <- ").append(describe(cause));
        }
        return builder.toString();
    }

    private interface ThrowingRunnable {
        void run() throws Exception;
    }
}
