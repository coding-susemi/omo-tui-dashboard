param([string]$Source, [string]$OutputDir)
$ErrorActionPreference = 'Stop'
# Paint the xterm cell grid in one batch. Use integer strokes across cell seams.
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
public static class Grid {
    static bool Stroke(Graphics g, Brush brush, string glyph, int x, int y) {
        // Arms: left 1, right 2, up 4, down 8. All meet at (4,11).
        int arms;
        switch (glyph) {
            case "\u2500": arms=3; break;
            case "\u2502": arms=12; break;
            case "\u250c": arms=10; break;
            case "\u2510": arms=9; break;
            case "\u2514": arms=6; break;
            case "\u2518": arms=5; break;
            case "\u251c": arms=14; break;
            case "\u2524": arms=13; break;
            case "\u252c": arms=11; break;
            case "\u2534": arms=7; break;
            case "\u253c": arms=15; break;
            case "\u2501": g.FillRectangle(brush,x,y+10,10,3); return true;
            case "\u2503": g.FillRectangle(brush,x+3,y,3,22); return true;
            case "\u2523":
            case "\u254b":
                g.FillRectangle(brush,x+3,y,3,22);
                int start = glyph=="\u2523" ? 4 : 0;
                g.FillRectangle(brush,x+start,y+10,10-start,3);
                return true;
            case "\u2588": g.FillRectangle(brush,x,y,10,22); return true;
            case "\u258c": g.FillRectangle(brush,x,y,5,22); return true;
            default: return false;
        }
        if ((arms&1)!=0) g.FillRectangle(brush,x,y+11,5,1);
        if ((arms&2)!=0) g.FillRectangle(brush,x+4,y+11,6,1);
        if ((arms&4)!=0) g.FillRectangle(brush,x+4,y,1,12);
        if ((arms&8)!=0) g.FillRectangle(brush,x+4,y+11,1,11);
        return true;
    }

    public static void Paint(string file, string output) {
        var lines = File.ReadAllLines(file);
        var size = lines[0].Split('\t');
        using (var image = new Bitmap(int.Parse(size[0])*10, int.Parse(size[1])*22))
        using (var g = Graphics.FromImage(image))
        using (var regular = new Font("Consolas", 17, FontStyle.Regular, GraphicsUnit.Pixel))
        using (var bold = new Font("Consolas", 17, FontStyle.Bold, GraphicsUnit.Pixel))
        using (var italic = new Font("Consolas", 17, FontStyle.Italic, GraphicsUnit.Pixel))
        using (var strongItalic = new Font("Consolas", 17, FontStyle.Bold | FontStyle.Italic, GraphicsUnit.Pixel))
        using (var wide = new Font("Malgun Gothic", 18, FontStyle.Regular, GraphicsUnit.Pixel))
        using (var wideBold = new Font("Malgun Gothic", 18, FontStyle.Bold, GraphicsUnit.Pixel))
        using (var tick = new Font("Segoe UI Symbol", 12, FontStyle.Regular, GraphicsUnit.Pixel))
        using (var emoji = new Font("Segoe UI Emoji", 16, FontStyle.Regular, GraphicsUnit.Pixel))
        using (var brush = new SolidBrush(Color.Black))
        using (var format = new StringFormat(StringFormat.GenericTypographic)) {
            g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;
            var fonts = new [] { regular, bold, italic, strongItalic };
            for (int pass=0; pass<2; pass++) {
                for (int i=1; i<lines.Length; i++) {
                    var c = lines[i].Split('\t');
                    int x=int.Parse(c[0])*10, y=int.Parse(c[1])*22;
                    brush.Color = Color.FromArgb(int.Parse(c[4-pass]) | (255 << 24));
                    int width=int.Parse(c[2])*10, style=int.Parse(c[5]);
                    if (pass==0) { g.FillRectangle(brush,x,y,width,22); continue; }
                    if ((style&32)!=0) continue;
                    if ((style&4)!=0) {
                        var fg=brush.Color;
                        var bg=Color.FromArgb(int.Parse(c[4]) | (255 << 24));
                        brush.Color=Color.FromArgb((fg.R*2+bg.R)/3,(fg.G*2+bg.G)/3,(fg.B*2+bg.B)/3);
                    }
                    string glyph=c[6];
                    if (glyph.Trim().Length>0 && !Stroke(g,brush,glyph,x,y)) {
                        if (char.IsSurrogate(glyph[0])) g.DrawString(glyph,emoji,brush,x,y,format);
                        else if (glyph=="\u2713") g.DrawString(glyph,tick,brush,x,y+3,format);
                        else if (width==20) g.DrawString(glyph,(style&1)!=0 ? wideBold : wide,brush,x+1,y-1,format);
                        else g.DrawString(glyph,fonts[style&3],brush,x,y,format);
                    }
                    if ((style&8)!=0) g.FillRectangle(brush,x,y+11,width,1);
                    if ((style&16)!=0) g.FillRectangle(brush,x,y+19,width,1);
                }
            }
            image.Save(output, ImageFormat.Png);
        }
    }
}
'@
Get-ChildItem -LiteralPath $Source -Filter '*.cells' | ForEach-Object {
    [Grid]::Paint($_.FullName, (Join-Path $OutputDir ($_.BaseName + '.png')))
}
