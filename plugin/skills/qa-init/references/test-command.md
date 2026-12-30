# Running tests through the project's own command

On an Agent-assisted stack, `/qa-execute` runs one bound test at a time with the project's own command,
and reads the result from a file that a **reporter** in the test project writes. `/qa-codegen` runs a new
test the same way before linking it, as `/qa-adopt` does an existing one, and `/qa-codefix` before keeping a repair. Without the reporter every
run is blocked, so propose the two together.

## The command

```yaml
test_runner:
  tool: command
  command: ["mvn", "-q", "test", "-Dgroups={key}"]
  dir: .
  target_env: [BASE_URL]
```

- `command` lists the program and its arguments. It starts directly, without a shell, so each argument is
  its own item, and pipes, `&&` and `VAR=value` don't work. Name a script in the repository when the
  project needs them.
- `{key}` is where the Automation key goes: in at least one argument, never as the program. The command
  must run only the tests that carry that key, by the tag, marker or name filter the framework has.
- `dir` is the folder it starts in, from the repository root. `target_env` names the environment variables
  that receive the Target's origin, as for the other tools.
- `launcher`, `task` and `args` belong to the other tools and are refused here.
- `timeout_minutes`, optional for every tool, is how long one test process may run before it is stopped and
  its test is blocked: a whole number from 1 to 1440, 10 when left out. Set it only when a test needs longer.
- A key must start with a letter, a digit or `_`, and hold only those and `.`, `:` and `-`. Any other key
  is blocked, because it could be read as an option or reach a shell.

Work it out from the build files, the CI workflow and the README. Take the command the team already runs,
then add the filter.

## The results file

Each attempt gets a new, empty location in the environment variable `QA_RESULTS_FILE`. The reporter writes
one entry per Automation key that ran:

```json
{ "automations": [{ "key": "aut_1a2b3c", "status": "failed", "message": "expected 14 days but was 7" }] }
```

`status` is `passed`, `failed`, `skipped`, `flaky` or `blocked`. `message` is optional.

A test of a case with a "Repeat for" table writes one entry for each row, naming it in `row`:

```json
{ "automations": [{ "key": "aut_1a2b3c", "row": "Admin", "status": "passed" }, { "key": "aut_1a2b3c", "row": "Admin read-only", "status": "failed" }] }
```

`row` is the row's name exactly as the table's first column writes it. When no entry of a key has a `row`,
the case gets one result, marked "rows not reported". A table row that no entry names is blocked.

The file decides the result, not the exit code:

| The run | The result |
|---|---|
| No file, an unreadable one, or no entry for the key | Blocked, saying what is missing |
| Several entries for the key, such as a parameterized test's | The worst one, and the worst one for each `row` |
| `skipped` | Blocked as skipped, never a pass |
| `passed`, but the command failed | Blocked, saying they disagree |
| The command ran past `timeout_minutes` | Blocked, giving the time, and not tried again |
| `failed` | Failed, whatever the exit code. Tried again up to `execute.automation_retries` times |

## A reporter for JUnit 5

The key is a tag on the test, `@Tag("aut_1a2b3c")`, so `-Dgroups={key}` selects it. The reporter is a JUnit
Platform listener with three parts. It needs Java 16 or later.

1. A test dependency on `org.junit.platform:junit-platform-launcher`, in the version that belongs to the
   project's JUnit (1.11.4 for JUnit 5.11.4).
2. `src/test/resources/META-INF/services/org.junit.platform.launcher.TestExecutionListener`, holding the
   class's full name: `demo.QaResultsReporter`.
3. The class. Set `KEY` to the project's Automation key pattern:

```java
package demo;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import java.util.stream.Stream;
import org.junit.platform.engine.TestExecutionResult;
import org.junit.platform.engine.TestExecutionResult.Status;
import org.junit.platform.launcher.TestExecutionListener;
import org.junit.platform.launcher.TestIdentifier;
import org.junit.platform.launcher.TestPlan;

/** Writes each Automation key's result to QA_RESULTS_FILE. Does nothing when that is not set. */
public class QaResultsReporter implements TestExecutionListener {
  /** The project's automation_key_pattern. */
  private static final Pattern KEY = Pattern.compile("aut_[0-9a-z]{6}");
  private static final List<String> WORST_FIRST = List.of("failed", "skipped", "passed");

  private record Result(String status, String message) {}

  private final Map<String, Result> results = new TreeMap<>();
  private TestPlan running;

  @Override
  public void testPlanExecutionStarted(TestPlan testPlan) {
    running = testPlan;
  }

  @Override
  public void executionSkipped(TestIdentifier test, String reason) {
    keep(withDescendants(test), "skipped", reason);
  }

  @Override
  public void executionFinished(TestIdentifier test, TestExecutionResult result) {
    String message = result.getThrowable().map(Throwable::toString).orElse(null);
    if (result.getStatus() == Status.FAILED) {
      // A class whose setup failed never reports its tests, so they fail with it.
      keep(withDescendants(test), "failed", message);
    } else if (result.getStatus() == Status.ABORTED) {
      keep(withDescendants(test), "skipped", message);
    } else if (test.isTest()) {
      keep(Stream.of(test), "passed", null);
    }
  }

  private Stream<TestIdentifier> withDescendants(TestIdentifier test) {
    return Stream.concat(Stream.of(test), running.getDescendants(test).stream());
  }

  /**
   * Keeps the worst result of each key and row. A parameterized test's invocation is named for its row,
   * so declare it with name = "{0}" and pass the row's name first.
   */
  private synchronized void keep(Stream<TestIdentifier> tests, String status, String message) {
    tests.forEach(test -> {
      String row = test.getUniqueId().contains("[test-template-invocation:")
          ? test.getDisplayName().replaceAll("^\"(.*)\"$", "$1") : "";
      test.getTags().stream()
          .map(tag -> tag.getName())
          .filter(name -> KEY.matcher(name).matches())
          .forEach(key -> results.merge(key + "\t" + row, new Result(status, message), (a, b) ->
              WORST_FIRST.indexOf(b.status()) < WORST_FIRST.indexOf(a.status()) ? b : a));
    });
  }

  @Override
  public void testPlanExecutionFinished(TestPlan testPlan) {
    String target = System.getenv("QA_RESULTS_FILE");
    if (target == null || target.isBlank()) return;
    Path file = Path.of(target);
    // Another module's run may have written its results already.
    if (results.isEmpty() && Files.exists(file)) return;
    String commit = System.getenv("QA_COMMIT_SHA");
    String entries = results.entrySet().stream()
        .map(e -> {
          String[] at = e.getKey().split("\t", 2);
          return "{\"key\":" + json(at[0]) + (at[1].isEmpty() ? "" : ",\"row\":" + json(at[1]))
              + ",\"status\":" + json(e.getValue().status())
              + (e.getValue().message() == null ? "" : ",\"message\":" + json(e.getValue().message())) + "}";
        })
        .collect(Collectors.joining(",\n  "));
    try {
      Files.writeString(file, "{" + (commit == null || commit.isBlank() ? "" : "\"commit_sha\":" + json(commit) + ",")
          + "\"automations\":[\n  " + entries + "\n]}\n");
    } catch (IOException e) {
      throw new UncheckedIOException(e);
    }
  }

  private static String json(String text) {
    StringBuilder out = new StringBuilder("\"");
    for (char c : text.toCharArray()) {
      if (c == '"' || c == '\\') out.append('\\').append(c);
      else if (c < 0x20) out.append(String.format("\\u%04x", (int) c));
      else out.append(c);
    }
    return out.append('"').toString();
  }
}
```

A test run is one file, so in a build with several modules or test processes the last one to finish wins:
point `dir` or `-pl` at one module.

## The same reporter in CI

A CI job can give a release plan its proof from the full suite. Run every test once with both variables set,
from a clean checkout of the commit that holds `.qa/` and the tests:

```bash
QA_RESULTS_FILE="$RUNNER_TEMP/proof.json" QA_COMMIT_SHA="$(git rev-parse HEAD)" mvn -q test
```

`QA_COMMIT_SHA` adds the full `commit_sha` that a proof needs. Keep the file even when tests fail, then pass
it to `/qa-plan` as its `--proof` file. A proof holds each key once, or once for each `row`,
which is why the reporter keeps the worst result itself.

## Another framework

Keep the contract and change the parts: the framework's own filter for `{key}`, and its own hook for
finished tests (a plugin, a listener or a custom reporter). Check that the reporter covers these, since each
one otherwise turns into a missing or wrong result:

- a skipped test, and a test in a skipped group
- a test whose shared setup failed, which some frameworks never report as a test
- a parameterized test, where one failing case must win, and each case names its `row` when it tests a table
- a run without `QA_RESULTS_FILE`, where it does nothing
