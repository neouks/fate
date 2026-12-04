// Set the flag in Node so the build works with cmd.exe and POSIX shells.
process.env.NEXT_EXPORT = '1';
process.argv.splice(2, 0, 'build');
await import('next/dist/bin/next');
