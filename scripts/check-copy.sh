#!/bin/sh
# Compares two copies of a vault, file by file and in both directions, by
# content. Reads only; changes nothing.
#
#   scripts/check-copy.sh <original> <copy>            everything
#   scripts/check-copy.sh --notes <original> <copy>    notes and attachments
#                         only: no hidden files or folders (settings, .trash)
#   --dates               also compares when files were last changed
#
# Names count as equal when Obsidian shows them the same: accents stored in
# another form, and the narrow space macOS puts in screenshot names.
# Prints SAME and exits 0 only if nothing is missing, extra or different, and
# nothing in the original is a symbolic link, unreadable or still in iCloud.
set -eu
exec perl - "$@" <<'PERL'
use strict; use warnings;
use Digest::SHA; use Encode qw(decode); use File::Find; use Unicode::Normalize qw(NFC);
binmode STDOUT, ':utf8';
my ($notes, $dates) = (0, 0);
while (@ARGV && $ARGV[0] =~ /^--/) {
    my $o = shift @ARGV;
    if ($o eq '--notes') { $notes = 1 } elsif ($o eq '--dates') { $dates = 1 } else { @ARGV = (); }
}
die "usage: check-copy.sh [--notes] [--dates] <original> <copy>\n" unless @ARGV == 2;
my $bad = 0;
sub bad { print "$_[0]\n"; $bad++ }

sub files {
    my ($root, $original) = @_;
    $root =~ s{/+$}{};
    -d $root or die "$root is not a folder\n";
    my %f;
    find({ no_chdir => 1, wanted => sub {
        my $path = $File::Find::name;
        return if $path eq $root;
        my $raw = substr($path, length($root) + 1);
        my $rel = eval { decode('UTF-8', $raw, Encode::FB_CROAK | Encode::LEAVE_SRC) };
        return bad("NAME NOT UTF-8 $path") unless defined $rel;
        $rel =~ s/[\x{00A0}\x{202F}]/ /g;
        $rel = NFC($rel);
        my ($name) = $rel =~ m{([^/]+)$};
        if ($notes && $name =~ /^\./ && $name !~ /\.icloud$/) { $File::Find::prune = 1; return }
        return if $name eq '.DS_Store';
        my @st = lstat $path;
        return bad("UNREADABLE $rel") unless @st;
        if (-l _) { bad("SYMBOLIC LINK $rel") if $original; return }
        if (-d _) { bad("UNREADABLE FOLDER $rel") unless -r $path && -x $path; return }
        return unless -f _;
        bad("STILL IN ICLOUD $rel") if $name =~ /\.icloud$/;
        return bad("SAME NAME TWICE $rel") if exists $f{$rel};
        $f{$rel} = $path;
    } }, $root);
    return \%f;
}
sub sha {
    my $d = Digest::SHA->new(256);
    return eval { $d->addfile($_[0], 'b'); $d->hexdigest };
}

my ($from, $to) = (files($ARGV[0], 1), files($ARGV[1], 0));
for my $p (sort keys %$from) {
    if (!exists $to->{$p}) { bad("MISSING $p"); next }
    my ($a, $b) = (sha($from->{$p}), sha($to->{$p}));
    if (!defined $a || !defined $b) { bad("UNREADABLE $p") }
    elsif ($a ne $b) { bad("DIFFERENT $p") }
    elsif ($dates && abs((stat $from->{$p})[9] - (stat $to->{$p})[9]) > 2) { bad("OTHER DATE $p") }
}
exists $from->{$_} or bad("EXTRA $_") for sort keys %$to;
my $n = keys %$from;
if (!$n) { print "NOTHING TO COMPARE\n"; exit 1 }
if ($bad) { print "$bad problems in $n files\n"; exit 1 }
print "SAME: $n files\n";
PERL
