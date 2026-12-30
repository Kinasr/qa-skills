# One test for a Repeat for table

A Case whose `codegen brief` entry has `repeat` gets one parameterised test with one `@AutomationKey`, covering every row.

- The test takes the Role, each other column and the outcome as parameters, from one list that copies `repeat.rows`.
- Map each name in `repeat.outcomes` to a ready assertion, and let the row's outcome select it, so the test body has no `if`.
- Sign in as the row's Role; a signed-out row signs in as nobody.
- Give each test run the row's name exactly, since results are matched to rows by that name:
  - Playwright: one `test` per row, in a loop over the list, titled with the name alone (`` `${row.name}` ``), the key in its tag.
  - Gradle (JUnit 5): `@ParameterizedTest(name = "{0}")`, with the row's name as the first argument.
  - Maven: as Gradle, with no `@DisplayName` on the test, and with this in the Surefire plugin's
    `<configuration>`. Show it to the engineer when the project lacks it:

    ```xml
    <statelessTestsetReporter implementation="org.apache.maven.plugin.surefire.extensions.junit5.JUnit5Xml30StatelessReporter">
      <usePhrasedTestCaseMethodName>true</usePhrasedTestCaseMethodName>
    </statelessTestsetReporter>
    ```
  - Agent-assisted: each results file entry names its row in `row`.

A test that reports no row names gives the Case one result, marked "rows not reported". A test that reports only some rows leaves the others blocked.
