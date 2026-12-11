# ISSUE-412: report totals are wrong around boundaries

Reported by finance, 2026-04-02:

> The March monthly report is missing every sale from March 31st.
>
> The weekly report for "the week of Wednesday 4 March 2026" includes sales from Sunday 1 March
> and leaves out Sunday 8 March. Our weeks are ISO weeks: Monday through Sunday.
>
> Also, order #9917 was placed at `2026-03-31T22:00:00-05:00`. That's 1 April in UTC, and all of
> our reporting is in UTC, but it got counted in March.

Please find the root causes and fix them. Don't just special-case these dates.
